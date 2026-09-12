import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack, type Accessor, type JSX } from "solid-js";
import { getReaderControls, useReaderContext } from "./Context";
import { createReaderGestures, type ReaderGestureViewport } from "./gestures";
import { ReaderPageView } from "./Page";
import { ReaderPositionBar } from "./PositionBar";
import { ZoomOverlay, type ZoomOverlayImage } from "./ZoomOverlay";
import { pageFrameSize } from "./layout";
import { createPagesScroller, type SlotElements, type ScrollBounds, type ViewportCenterAnchor } from "./scroller";
import { ScrollAnimator, ScrollFlingAnimator, type ScrollMotion } from "../kit/animation";
import { createPointerGestureElement } from "../kit/PointerGesture";
import { clamp, normalizedAspectRatio } from "../kit/helpers";
export interface ReaderViewportSize {
  /** Available reading area in CSS pixels. */
  width: number;
  height: number;
}

export interface ReaderViewportRef {
  size: Accessor<ReaderViewportSize | null>;
  /** First visible content page in reading order; null before layout or on the end screen. */
  firstVisiblePage: Accessor<number | null>;
  /**
   * Align a reading page after its frame is available. True means alignment completed;
   * replacement, user interruption or unmount settles the request with false.
   */
  moveToPage(pageNum: number, motion?: ScrollMotion): Promise<boolean>;
  /** Stop page movement and dragging without changing the committed reading page. */
  stopMotion(): void;
  /** Dismiss image zoom; return false when there was no zoom to dismiss. */
  closeZoom(): boolean;
}

export interface ReaderViewportProps {
  /** Initial normalized reading page, including the separate-cover and double-page rules. */
  initPage: number;
  /** Keep visited free-scroll frames mounted until native momentum settles. */
  retainScrollWindow: "horizontal" | "vertical" | null;
  /**
   * Report the reading page observed during user scrolling, not programmatic alignment.
   * Reader accepts this position without writing the same scroll offset back to the DOM.
   */
  onScrollPageChange(pageNum: number): void;
  /** Report native free-scroll activity so Reader can hold or extend the appropriate render window. */
  onScrollActivity(axis: "horizontal" | "vertical"): void;
  /** Center taps toggle tools; opening image zoom hides them. */
  onToggleToolbar(): void;
  onHideToolbar(): void;
}


const PAGE_SLOT_SPACING = 8;
const FALLBACK_ASPECT_RATIO = 1.42;
const HORIZONTAL_FLING_VELOCITY_MULTIPLIER = 1.4;
const HORIZONTAL_FLING_MAX_VELOCITY = 1.8;
const VERTICAL_FLING_VELOCITY_MULTIPLIER = 1.35;
const VERTICAL_FLING_MAX_VELOCITY = 2.4;
const VERTICAL_FLING_DECAY = 0.001;
const VERTICAL_FLING_MAX_FRAME_DELTA_MS = 96;
const NATIVE_SCROLL_TAP_GUARD_MS = 120;
type PageSlot = {
  pageNum: number;
  index: number;
  kind: "page" | "blank" | "end";
  frameWidth: number;
  frameHeight: number;
  elements: SlotElements | null;
};

export function ReaderViewport(props: ReaderViewportProps) {
  const ctx = useReaderContext();
  const controls = () => getReaderControls(ctx);
  const pageLayout = () => controls().pageLayout === "double" && controls().firstPageSeparate && ctx.position.page() === 1 ? "single" : controls().pageLayout;
  const pagedMode = () => controls().navigationMode === "paged";
  const initPageNum = untrack(() => props.initPage);
  const horizontalAxis = () => controls().direction !== "ttb";
  const [slots, setSlots] = createSignal<PageSlot[]>([]);
  const [revision, setRevision] = createSignal(0);
  const [size, setSize] = createSignal<ReaderViewportSize | null>(null);
  const [firstVisiblePage, setFirstVisiblePage] = createSignal<number | null>(null);
  const [scrollOffset, setScrollOffset] = createSignal(0);
  const [zoomImage, setZoomImage] = createSignal<ZoomOverlayImage | null>(null);
  let scroller!: HTMLDivElement;
  let scrollerApi!: ReturnType<typeof createPagesScroller>;
  let gestures!: ReturnType<typeof createReaderGestures>;
  let disposed = false;
  let resizeFrame: number | undefined;
  let scrollFrame: number | undefined;
  let programmaticFrame: number | undefined;
  let programmatic = false;
  let lastNativeScrollAt = Number.NEGATIVE_INFINITY;
  let syncingRevision = 0;
  const pages = { items: [] as PageSlot[] };
  const slotFor = (pageNum: number) => pages.items.find(slot => slot.pageNum === pageNum);
  const refresh = () => setRevision(value => value + 1);
  const viewportWidth = () => size()?.width ?? 1;
  const viewportHeight = () => size()?.height ?? 1;
  const scrollTop = () => scrollerApi.scrollTop();
  const aspectRatio = (pageNum: number) => {
    const resource = ctx.loading.page(pageNum);
    const width = resource?.element?.naturalWidth || resource?.image?.width;
    const height = resource?.element?.naturalHeight || resource?.image?.height;
    return width && height ? height / width : normalizedAspectRatio(resource?.page?.aspectRatio, FALLBACK_ASPECT_RATIO);
  };
  const horizontalAnchorOffset = (
    pageSlots: PageSlot[],
    anchor: ViewportCenterAnchor,
    leadingSpacerWidth: number,
  ): number | null => {
    const orderedSlots = controls().direction === "rtl" ? pageSlots.slice().reverse() : pageSlots;
    let offset = leadingSpacerWidth;
    for (const slot of orderedSlots) {
      const extent = slot.frameWidth + PAGE_SLOT_SPACING;
      if (slot.pageNum === anchor.pageNum) {
        return offset + extent * anchor.xRatio;
      }
      offset += extent;
    }
    return null;
  };
  const verticalAnchorOffset = (
    pageSlots: PageSlot[],
    anchor: ViewportCenterAnchor,
    topSpacerHeight: number,
  ): number | null => {
    let offset = topSpacerHeight;
    for (const slot of pageSlots) {
      const extent = slot.frameHeight + PAGE_SLOT_SPACING;
      if (slot.pageNum === anchor.pageNum) {
        return offset + extent * anchor.yRatio;
      }
      offset += extent;
    }
    return null;
  };
  const frameSize = (slot: PageSlot, pageAspectRatio = aspectRatio(slot.pageNum)) => {
    const scrolling = controls().navigationMode === "scroll";
    const reference = scrolling ? ctx.scrollScale.referenceImageSize() : null;
    return pageFrameSize({
      aspectRatio: pageAspectRatio,
      contentPage: slot.kind === "page",
      viewportWidth: viewportWidth(),
      viewportHeight: viewportHeight(),
      navigationMode: controls().navigationMode,
      pageLayout: pageLayout(),
      sizeScale: scrolling ? ctx.scrollScale.value() : null,
      reference,
      referenceAspectRatio: reference
        ? reference.height / reference.width
        : scrolling
          ? ctx.loading.page(props.initPage)?.page?.aspectRatio ?? FALLBACK_ASPECT_RATIO
          : FALLBACK_ASPECT_RATIO,
      horizontal: scrolling && horizontalAxis(),
    });
  };
  const applySlotSize = (slot: PageSlot, pageAspectRatio?: number) => {
    const frame = frameSize(slot, pageAspectRatio);
    slot.frameWidth = frame.width;
    slot.frameHeight = frame.height;
  };
  const verticalDefaultExtent = () => frameSize({
    pageNum: 0,
    index: 0,
    kind: "page",
    frameWidth: 1,
    frameHeight: 1,
    elements: null,
  }, FALLBACK_ASPECT_RATIO).height + PAGE_SLOT_SPACING;
  let verticalSpacerExtent = 1;
  const verticalTopSpacerHeight = (pageSlots = pages.items, extent = verticalSpacerExtent) =>
    Math.max(0, (pageSlots[0]?.pageNum ?? 1) - 1) * extent;
  const renderedVerticalTopSpacerHeight = () => {
    revision();
    return verticalTopSpacerHeight();
  };
  const horizontalDefaultExtent = () => frameSize({
    pageNum: 0,
    index: 0,
    kind: "page",
    frameWidth: 1,
    frameHeight: 1,
    elements: null,
  }, FALLBACK_ASPECT_RATIO).width + PAGE_SLOT_SPACING;
  let horizontalSpacerExtent = 1;
  const horizontalLeadingSpacerWidth = (pageSlots = pages.items, extent = horizontalSpacerExtent) => {
    if (pageSlots.length === 0) return 0;
    if (controls().direction === "rtl") {
      return ctx.source.totalPages
        ? Math.max(0, ctx.source.totalPages + 1 - pageSlots[pageSlots.length - 1]!.pageNum) * extent
        : 0;
    }
    return Math.max(0, pageSlots[0]!.pageNum - 1) * extent;
  };
  const renderedHorizontalLeadingSpacerWidth = () => {
    revision();
    return horizontalLeadingSpacerWidth();
  };
  const pageOffset = (pageNum: number) => {
    const elements = slotFor(pageNum)?.elements;
    return elements ? scrollerApi.slotOffset(elements, controls().navigationMode, controls().direction, pageLayout()) : null;
  };
  const verticalScrollBoundsForElements = (
    firstElements: SlotElements | null | undefined,
    lastElements: SlotElements | null | undefined,
  ): ScrollBounds | null => {
    const bounds: ScrollBounds = {};

    if (firstElements) {
      bounds.min = scrollerApi.slotTop(firstElements);
    }

    if (lastElements) {
      const lastElementsRect = lastElements.node.getBoundingClientRect();
      const lastElementsTop = scrollerApi.slotTop(lastElements);
      bounds.max = lastElementsTop + lastElementsRect.height - viewportHeight();
    }

    if (bounds.min === undefined && bounds.max === undefined) {
      return null;
    }

    if (bounds.min !== undefined && bounds.max !== undefined) {
      bounds.max = Math.max(bounds.min, bounds.max);
    }

    return bounds;
  };
  const verticalScrollBounds = (): ScrollBounds | null => {
    if (controls().navigationMode !== "scroll" || horizontalAxis()) {
      return null;
    }

    return verticalScrollBoundsForElements(
      slotFor(1)?.elements,
      ctx.source.totalPages ? slotFor(ctx.source.totalPages + 1)?.elements : null,
    );
  };
  const moveToTop = (nextScrollTop: number) => {
    scrollerApi.moveToTop(nextScrollTop, verticalScrollBounds());
  };
  const horizontalScrollBounds = (): ScrollBounds | null => {
    if (controls().navigationMode !== "scroll" || !horizontalAxis()) {
      return null;
    }
    const firstElements = slotFor(1)?.elements;
    const endElements = ctx.source.totalPages ? slotFor(ctx.source.totalPages + 1)?.elements : null;
    const bounds: ScrollBounds = {};
    if (controls().direction === "rtl") {
      if (firstElements) {
        bounds.max = scrollerApi.slotLeft(firstElements) +
          firstElements.node.getBoundingClientRect().width - viewportWidth();
      }
      if (endElements) {
        bounds.min = scrollerApi.slotLeft(endElements);
      }
    } else {
      if (firstElements) {
        bounds.min = scrollerApi.slotLeft(firstElements);
      }
      if (endElements) {
        bounds.max = scrollerApi.slotLeft(endElements) +
          endElements.node.getBoundingClientRect().width - viewportWidth();
      }
    }
    if (bounds.min !== undefined && bounds.max !== undefined) {
      bounds.max = Math.max(bounds.min, bounds.max);
    }
    return bounds.min === undefined && bounds.max === undefined ? null : bounds;
  };
  const moveToLeft = (nextScrollLeft: number) => {
    const bounds = horizontalScrollBounds();
    scrollerApi.moveToLeft(bounds
      ? clamp(nextScrollLeft, bounds.min ?? Number.NEGATIVE_INFINITY, bounds.max ?? Number.POSITIVE_INFINITY)
      : nextScrollLeft);
  };
  const pageNumAtPoint = (point: { clientX: number; clientY: number }): number | null => {
    const element = document.elementFromPoint(point.clientX, point.clientY);
    const pageNode = element instanceof Element ? element.closest<HTMLElement>(".ehpeek-page") : null;

    if (!pageNode || !scroller.contains(pageNode)) {
      return null;
    }

    const pageNum = Number(pageNode.dataset.ehpeekPageNum || "");
    return Number.isFinite(pageNum) ? pageNum : null;
  };

  // Alignment settles exactly once, including interruption and component disposal.
  const horizontalAnimator = new ScrollAnimator("x");
  const verticalAnimator = new ScrollAnimator("y");
  const flingAnimator = new ScrollFlingAnimator();
  let dragStartPosition: { left: number; top: number } | null = null;
  let settleMove: ((completed: boolean) => void) | null = null;
  let moveRevision = 0;
  // While an open is still settling (frame sizes, viewport bounds and the first
  // page's aspect ratio can all land after mount), realign to the requested page
  // on each reflow instead of preserving a pre-settle anchor. Cleared once the
  // reader has moved on (drag, a turn to another page, or zoom).
  let initialSeekActive = true;
  const suppressScrollObservation = () => {
    programmatic = true;
    window.cancelAnimationFrame(programmaticFrame ?? 0);
    programmaticFrame = window.requestAnimationFrame(() => {
      programmaticFrame = window.requestAnimationFrame(() => { programmatic = false; });
    });
  };
  const stopMotion = () => {
    moveRevision++;
    dragStartPosition = null;
    flingAnimator.cancel();
    horizontalAnimator.cancel();
    verticalAnimator.cancel();
    settleMove?.(false);
    settleMove = null;
  };
  const moveToPage = (pageNum: number, motion: ScrollMotion = "instant"): Promise<boolean> => {
    if (pageNum !== initPageNum) initialSeekActive = false;
    stopMotion();
    suppressScrollObservation();
    const token = moveRevision;
    return new Promise(resolve => {
      settleMove = resolve;
      queueMicrotask(() => untrack(() => {
        if (disposed || token !== moveRevision) return;
        const delta = pageOffset(pageNum);
        const complete = () => {
          if (token !== moveRevision) return;
          settleMove = null;
          suppressScrollObservation();
          setFirstVisiblePage(measureFirstVisiblePage());
          resolve(true);
        };
        if (delta === null) { settleMove = null; resolve(false); return; }
        programmatic = true;
        window.cancelAnimationFrame(programmaticFrame ?? 0);
        if (horizontalAxis()) horizontalAnimator.scrollTo(scroller, scrollerApi.scrollLeft() + delta, motion, complete);
        else if (pagedMode()) verticalAnimator.scrollTo(scroller, scrollTop() + delta, motion, complete);
        else { moveToTop(scrollTop() + delta); complete(); }
      }));
    });
  };
  const gestureDragging = createPointerGestureElement(
    () => ctx.disabled() || ctx.scrollScale.adjusting() ? null : scroller ?? null,
    () => gestures.pointer,
  );
  const centerPageNum = (): number | null => {
      for (const slot of pages.items) {
        if (slot.elements && slot.kind !== "blank" && scrollerApi.slotContainsViewportTarget(slot.elements, controls().direction)) {
          return slot.pageNum;
        }
      }

      return null;
  };
  const measureFirstVisiblePage = (): number | null => {
      let first: { distance: number; pageNum: number } | null = null;
      for (const slot of pages.items) {
        if (!slot.elements || slot.kind !== "page") {
          continue;
        }
        const distance = scrollerApi.slotViewportStartDistance(
          slot.elements,
          controls().direction,
        );
        if (distance !== null && (!first || distance < first.distance)) {
          first = { distance, pageNum: slot.pageNum };
        }
      }
      return first?.pageNum ?? null;
  };

  const actions: ReaderGestureViewport = {
    // Movement and its cancellation share the same motion owner.
    isDragging: gestureDragging,
    beginDrag(): void {
      initialSeekActive = false;
      stopMotion();
      programmatic = false;
      dragStartPosition = {
        left: scrollerApi.scrollLeft(),
        top: scrollTop(),
      };
    },
    cancelDrag: () => {
      dragStartPosition = null;
    },
    moveDrag(delta): boolean {
      if (dragStartPosition === null) {
        return false;
      }

      if (!pagedMode()) {
        moveToLeft(dragStartPosition.left - delta.dx);
        moveToTop(dragStartPosition.top - delta.dy);
      } else if (horizontalAxis()) {
        scrollerApi.moveToLeft(dragStartPosition.left - delta.dx);
      } else {
        moveToTop(dragStartPosition.top - delta.dy);
      }
      return true;
    },
    moveToLeft,
    moveToTop,
    moveToPage,
    stopMotion,
    cancelSimulatedScroll: () => flingAnimator.cancel(),
    hasRecentNativeScroll: () => performance.now() - lastNativeScrollAt <= NATIVE_SCROLL_TAP_GUARD_MS,
    startVerticalFlingFromDragVelocity(dragVelocityY, onStop): void {
      flingAnimator.start({
        axis: "y",
        scroller,
        initialVelocity: -dragVelocityY * VERTICAL_FLING_VELOCITY_MULTIPLIER,
        maxVelocity: VERTICAL_FLING_MAX_VELOCITY,
        decay: VERTICAL_FLING_DECAY,
        maxFrameDelta: VERTICAL_FLING_MAX_FRAME_DELTA_MS,
        setScrollPosition: moveToTop,
        canRun: () => !disposed && controls().navigationMode === "scroll" && !horizontalAxis(),
        onStop,
      });
    },
    startHorizontalFlingFromDragVelocity(dragVelocityX, onStop): void {
      flingAnimator.start({
        axis: "x",
        scroller,
        initialVelocity: -dragVelocityX * HORIZONTAL_FLING_VELOCITY_MULTIPLIER,
        maxVelocity: HORIZONTAL_FLING_MAX_VELOCITY,
        setScrollPosition: moveToLeft,
        canRun: () => !disposed && controls().navigationMode === "scroll" && horizontalAxis(),
        onStop,
      });
    },


    // Read-only measurements translate rendered slots into reader coordinates.
    scrollLeft: () => scrollerApi.scrollLeft(),
    scrollTop,
    viewportXRatio: (clientX) => scrollerApi.viewportXRatio(clientX),
    isHitEndPage(point): boolean {
      const pageNum = pageNumAtPoint(point);
      return pageNum !== null && slotFor(pageNum)?.kind === "end";
    },
    pageZoomScale(pageNum): number {
      const slot = slotFor(pageNum);
      const frameRect = slot?.elements?.frame.getBoundingClientRect();
      const resource = ctx.loading.page(pageNum);
      const imageWidth = resource?.element?.naturalWidth || resource?.image?.width;
      const imageHeight = resource?.element?.naturalHeight || resource?.image?.height;
      if (!frameRect || !imageWidth || !imageHeight) {
        return 1;
      }
      const readerScale = Math.min(frameRect.width / imageWidth, frameRect.height / imageHeight);
      const overlayScale = Math.min(
        1,
        viewportWidth() / imageWidth,
        viewportHeight() / imageHeight,
      );
      return readerScale > 0 && overlayScale > 0 ? readerScale / overlayScale : 1;
    },
    pageNumAtPoint,
  };


  const followScroll = () => {
    setFirstVisiblePage(measureFirstVisiblePage());
    if (ctx.disabled() || ctx.scrollScale.adjusting() || zoomImage() || pagedMode() || programmatic) return;
    const page = centerPageNum();
    if (page !== null && page !== ctx.position.page()) props.onScrollPageChange(page);
  };
  const onScroll = () => {
    // Native scrolling bypasses gesture bounds; window padding is not a reading destination.
    if (!pagedMode() && !ctx.scrollScale.adjusting() && !zoomImage()) {
      if (horizontalAxis()) moveToLeft(scrollerApi.scrollLeft());
      else moveToTop(scrollTop());
    }
    setScrollOffset(horizontalAxis() ? scrollerApi.scrollLeft() : scrollTop());
    if (programmatic) return;
    if (!gestureDragging() && !flingAnimator.running()) lastNativeScrollAt = performance.now();
    initialSeekActive = false;
    if (!pagedMode()) props.onScrollActivity(horizontalAxis() ? "horizontal" : "vertical");
    if (gestureDragging() || scrollFrame !== undefined) return;
    scrollFrame = window.requestAnimationFrame(() => untrack(() => {
      scrollFrame = undefined;
      followScroll();
    }));
  };

  // Frame identity survives window changes; loading owns the image lifetime independently.
  let previousMode = "";
  let previousDirection = "";
  let previousPageLayout = "";
  let previousViewportSize: ReaderViewportSize | null = null;
  createEffect(() => {
    const windowNumbers = ctx.loading.windowPages();
    const mode = controls().navigationMode;
    const direction = controls().direction;
    const layout = pageLayout();
    const viewportSize = size();
    const verticalScrolling = mode === "scroll" && direction === "ttb";
    const horizontalScrolling = mode === "scroll" && direction !== "ttb";
    const scrollAxis = verticalScrolling ? "vertical" : horizontalScrolling ? "horizontal" : null;
    const retainWindow = scrollAxis !== null && props.retainScrollWindow === scrollAxis;
    const oldTopSpacerHeight = verticalScrolling ? verticalTopSpacerHeight() : 0;
    const oldLeadingSpacerWidth = horizontalScrolling ? horizontalLeadingSpacerWidth() : 0;
    const nextVerticalSpacerExtent = verticalScrolling && (!retainWindow || verticalSpacerExtent === 1)
      ? verticalDefaultExtent()
      : verticalSpacerExtent;
    const nextHorizontalSpacerExtent = horizontalScrolling && (!retainWindow || horizontalSpacerExtent === 1)
      ? horizontalDefaultExtent()
      : horizontalSpacerExtent;
    const scrollWindowNumbers = mode === "scroll"
      ? windowNumbers.filter(pageNum => pageNum >= 1 && (!ctx.source.totalPages || pageNum <= ctx.source.totalPages + 1))
      : windowNumbers;
    const numbers = retainWindow
      ? [...new Set([...pages.items.map(slot => slot.pageNum), ...scrollWindowNumbers])].sort((left, right) => left - right)
      : scrollWindowNumbers;
    const anchorMoveRevision = moveRevision;
    const windowChanged = pages.items.length !== numbers.length ||
      pages.items.some((slot, index) => slot.pageNum !== numbers[index]);
    const nativeScrollWindowChange = scrollAxis !== null && windowChanged &&
      previousMode === mode && previousDirection === direction && previousPageLayout === layout &&
      previousViewportSize?.width === viewportSize?.width && previousViewportSize?.height === viewportSize?.height;
    const anchor = settleMove ? null : scrollerApi.centerAnchor();
    const oldOffset = anchor && nativeScrollWindowChange && horizontalAxis()
      ? horizontalAnchorOffset(pages.items, anchor, oldLeadingSpacerWidth)
      : null;
    const oldLeft = scrollerApi.scrollLeft();
    const oldVerticalOffset = anchor && nativeScrollWindowChange && verticalScrolling
      ? verticalAnchorOffset(pages.items, anchor, oldTopSpacerHeight)
      : null;
    const oldTop = scrollTop();
    const previous = new Map(pages.items.map(slot => [slot.pageNum, slot]));
    const previousSizes = pages.items.map(slot => ({ page: slot.pageNum, width: slot.frameWidth, height: slot.frameHeight }));
    const previousFirstPage = previousSizes[0]?.page;
    const previousLastPage = previousSizes[previousSizes.length - 1]?.page;
    pages.items = numbers.map((pageNum, index) => {
      const previousSlot = previous.get(pageNum);
      const slot = previousSlot ?? {
        pageNum, index, kind: pageNum < 1 || (ctx.source.totalPages && pageNum > ctx.source.totalPages + 1) ? "blank"
          : ctx.source.totalPages && pageNum === ctx.source.totalPages + 1 ? "end" : "page",
        frameWidth: 1, frameHeight: 1, elements: null,
      };
      slot.index = index;
      // The physical-left spacer represents unmounted pages before the rendered
      // strip (lower numbers in LTR, higher numbers in RTL). Replacing part of it
      // during momentum must use exactly its estimated width so scrollLeft stays put.
      if (!previousSlot && retainWindow && horizontalScrolling &&
        (direction === "rtl" ? pageNum > (previousLastPage ?? pageNum) : pageNum < (previousFirstPage ?? pageNum))) {
        const fallbackFrame = frameSize(slot, FALLBACK_ASPECT_RATIO);
        slot.frameWidth = Math.max(1, nextHorizontalSpacerExtent - PAGE_SLOT_SPACING);
        slot.frameHeight = fallbackFrame.height;
      }
      // Prepending must consume exactly the same height from the top spacer. Real
      // image geometry is applied after momentum settles, outside native scrolling.
      if (!previousSlot && retainWindow && verticalScrolling && pageNum < (previousFirstPage ?? pageNum)) {
        const fallbackFrame = frameSize(slot, FALLBACK_ASPECT_RATIO);
        slot.frameWidth = fallbackFrame.width;
        slot.frameHeight = Math.max(1, nextVerticalSpacerExtent - PAGE_SLOT_SPACING);
      }
      return slot;
    });
    for (const slot of pages.items) {
      if (!retainWindow) applySlotSize(slot);
      else if (slot.frameWidth === 1 && slot.frameHeight === 1) applySlotSize(slot);
    }
    const nextTopSpacerHeight = verticalScrolling
      ? verticalTopSpacerHeight(pages.items, nextVerticalSpacerExtent)
      : 0;
    const nextLeadingSpacerWidth = horizontalScrolling
      ? horizontalLeadingSpacerWidth(pages.items, nextHorizontalSpacerExtent)
      : 0;
    const changed = previousMode !== mode || previousDirection !== direction || previousPageLayout !== layout ||
      previousViewportSize?.width !== viewportSize?.width || previousViewportSize?.height !== viewportSize?.height ||
      oldTopSpacerHeight !== nextTopSpacerHeight || oldLeadingSpacerWidth !== nextLeadingSpacerWidth ||
      previousSizes.length !== pages.items.length || pages.items.some((slot, index) => {
        const old = previousSizes[index];
        return !old || old.page !== slot.pageNum || old.width !== slot.frameWidth || old.height !== slot.frameHeight;
      });
    // Loading/error changes repaint Page, but must not interrupt a scroll with unchanged geometry.
    if (!changed) return;
    previousMode = mode;
    previousDirection = direction;
    previousPageLayout = layout;
    previousViewportSize = viewportSize;
    verticalSpacerExtent = nextVerticalSpacerExtent;
    horizontalSpacerExtent = nextHorizontalSpacerExtent;
    setSlots(pages.items.slice());
    refresh();
    const nextOffset = anchor && nativeScrollWindowChange && horizontalAxis()
      ? horizontalAnchorOffset(pages.items, anchor, nextLeadingSpacerWidth)
      : null;
    const nextVerticalOffset = anchor && nativeScrollWindowChange && verticalScrolling
      ? verticalAnchorOffset(pages.items, anchor, nextTopSpacerHeight)
      : null;
    const token = ++syncingRevision;
    // Offset deltas compensate for frames removed before the same image-relative anchor.
    const horizontallyReanchored = oldOffset !== null && nextOffset !== null;
    if (horizontallyReanchored) {
      const nextLeft = oldLeft + nextOffset - oldOffset;
      if (Math.abs(nextLeft - oldLeft) >= 0.5) {
        suppressScrollObservation();
        moveToLeft(nextLeft);
      }
    }
    const verticallyReanchored = oldVerticalOffset !== null && nextVerticalOffset !== null;
    if (verticallyReanchored) {
      // During momentum the spacer makes this delta zero; after settling, use the
      // slot model synchronously so iOS never paints an uncompensated window trim.
      const nextTop = oldTop + nextVerticalOffset - oldVerticalOffset;
      if (Math.abs(nextTop - oldTop) >= 0.5) {
        suppressScrollObservation();
        moveToTop(nextTop);
      }
    }
    queueMicrotask(() => {
      if (disposed || token !== syncingRevision) return;
      if (initialSeekActive && !settleMove) {
        // Still settling the initial open: realign exactly to the requested page
        // so a pre-settle size error isn't frozen in place by the anchor below.
        void moveToPage(initPageNum);
      } else if (anchor && !horizontallyReanchored && !verticallyReanchored && !settleMove && anchorMoveRevision === moveRevision) {
        // A newer seek/turn takes precedence over the anchor captured for this reflow.
        suppressScrollObservation();
        scrollerApi.restoreCenterAnchor(anchor);
      }
      setFirstVisiblePage(measureFirstVisiblePage());
    });
  });
  // Entering zoom counts as moving on from the initial open.
  createEffect(() => { if (zoomImage()) initialSeekActive = false; });
  const stripStyle = () => {
    revision();
    if (pagedMode()) return {};
    return horizontalAxis()
      ? { height: `${Math.max(viewportHeight(), ...pages.items.map(slot => slot.frameHeight))}px`, width: "max-content" }
      : { width: `${Math.max(viewportWidth(), ...pages.items.map(slot => slot.frameWidth))}px` };
  };
  onMount(() => {
    const measure = () => {
      setSize({ width: Math.max(1, scroller.clientWidth || window.innerWidth), height: Math.max(1, scroller.clientHeight || window.innerHeight) });
    };
    measure();
    const observer = new ResizeObserver(() => {
      if (resizeFrame !== undefined) return;
      resizeFrame = window.requestAnimationFrame(() => { resizeFrame = undefined; measure(); });
    });
    observer.observe(scroller);
    onCleanup(() => observer.disconnect());
    ctx.refs.bindViewport({
      size, firstVisiblePage, moveToPage, stopMotion,
      closeZoom() {
        if (!zoomImage()) return false;
        setZoomImage(null);
        return true;
      },
    });
    scroller.focus({ preventScroll: true });
    void moveToPage(props.initPage);
  });
  onCleanup(() => {
    disposed = true;
    stopMotion();
    window.cancelAnimationFrame(resizeFrame ?? 0);
    window.cancelAnimationFrame(scrollFrame ?? 0);
    window.cancelAnimationFrame(programmaticFrame ?? 0);
    ctx.refs.bindViewport(null);
  });

  return <>
    <ZoomOverlay image={zoomImage()} onClose={() => setZoomImage(null)}
      actionsRef={zoom => { gestures = createReaderGestures({
        viewport: actions, zoom, zoomImage: [zoomImage, setZoomImage],
        onToggleToolbar: () => props.onToggleToolbar(),
        onHideToolbar: () => props.onHideToolbar(),
        followScroll,
      }); }} />
    <div class="ehpeek-reader-canvas">
      <div ref={element => { scroller = element; scrollerApi = createPagesScroller(element); }}
        class="ehpeek-reader-scroller"
        data-navigation-mode={controls().navigationMode} data-read-direction={controls().direction}
        data-page-layout={pageLayout()} data-zoom-active={zoomImage() !== null} tabIndex={-1}
        onScroll={onScroll} onWheel={event => gestures.wheel(event)}>
        <main class="ehpeek-reader-page-strip" style={stripStyle()}>
          <div class="ehpeek-reader-horizontal-spacer" aria-hidden="true"
            style={{ "--reader-horizontal-spacer-width": `${renderedHorizontalLeadingSpacerWidth()}px` }} />
          <div class="ehpeek-reader-vertical-spacer" aria-hidden="true"
            style={{ "--reader-vertical-spacer-height": `${renderedVerticalTopSpacerHeight()}px` }} />
          <For each={slots()}>{slot => <PageFrame slot={slot} revision={revision()}
            visualIndex={controls().direction === "rtl" ? slots().length - 1 - slot.index : slot.index}
            side={!pagedMode() || pageLayout() !== "double" ? null
              : (Math.abs(slot.pageNum - ctx.position.page()) % 2 === 0) === (controls().direction === "rtl") ? "right" : "left"} />}</For>
        </main>
      </div>
    </div>
    <Show when={!pagedMode() && controls().direction === "ttb" && (ctx.source.totalPages ?? 0) > 1}>
      <ReaderPositionBar scrollOffset={scrollOffset()} viewportLength={viewportHeight()} narrow={viewportWidth() < window.innerWidth} />
    </Show>
  </>;
}

function PageFrame(props: { slot: PageSlot; revision: number; visualIndex: number; side: "left" | "right" | null }): JSX.Element {
  let node!: HTMLElement;
  const style = () => {
    void props.revision;
    const short = Math.min(props.slot.frameWidth, props.slot.frameHeight);
    return {
      "--reader-page-height": `${props.slot.frameHeight + PAGE_SLOT_SPACING}px`,
      "--reader-page-width": `${props.slot.frameWidth + PAGE_SLOT_SPACING}px`,
      "--reader-frame-width": `${props.slot.frameWidth}px`,
      "--reader-frame-height": `${props.slot.frameHeight}px`,
      "--reader-end-font-size": `${Math.max(10, short * 0.11)}px`,
      "--reader-end-padding": `${Math.min(24, Math.max(4, short * 0.06))}px`,
      order: String(props.visualIndex),
    };
  };
  onCleanup(() => { props.slot.elements = null; });
  return <section ref={node} class="ehpeek-page" data-pair-side={props.side} data-ehpeek-page-num={String(props.slot.pageNum)} style={style()}>
    <div ref={frame => { props.slot.elements = { node, frame }; }} class="ehpeek-reader-page-frame">
      <ReaderPageView pageNum={props.slot.pageNum} />
    </div>
  </section>;
}
