import {
  animationFrameScheduler,
  combineLatest,
  defer,
  EMPTY,
  fromEvent,
  merge,
  Observable,
  of,
  skip,
  timer,
} from 'rxjs';
import {
  debounceTime,
  delay,
  distinctUntilChanged,
  filter,
  map,
  pairwise,
  scan,
  share,
  startWith,
  switchMap,
  takeUntil,
  withLatestFrom,
} from 'rxjs/operators';
import { coerceBooleanProperty, coerceNumberProperty } from '../../util';
import { BERG_LAYOUT_TAG_NAME, BergLayoutElement } from '../layout';
import {
  BERG_LAYOUT_NO_TRANSITION_CLASS,
  BERG_LAYOUT_RESIZING_HORIZONTAL_CLASS,
  BERG_LAYOUT_RESIZING_VERTICAL_CLASS,
} from '../layout/layout-config-private';
import { WebComponent } from '../web-component';
import {
  BERG_PANEL_ATTRIBUTE_BY_INPUT,
  BERG_PANEL_COLLAPSE_GESTURE_FRACTIONAL_THRESHOLD,
  BERG_PANEL_COLLAPSE_GESTURE_THRESHOLD,
  BERG_PANEL_DEFAULT_INPUTS,
  BERG_PANEL_EXPAND_GESTURE_THRESHOLD,
  BERG_PANEL_GESTURE_ZONE_SIZE,
  BERG_PANEL_INPUT_BY_ATTRIBUTE,
  BERG_PANEL_SLOTS,
  BERG_PANEL_TAG_NAME,
} from './panel-config';
import {
  BERG_PANEL_ABSOLUTE_CLASS,
  BERG_PANEL_ANIMATION_DURATION,
  BERG_PANEL_BACKDROP_ANIMATION_DURATION,
  BERG_PANEL_BACKDROP_Z_INDEX,
  BERG_PANEL_CLASS,
  BERG_PANEL_CLASSES_BY_SLOT,
  BERG_PANEL_COLLAPSED_CLASS,
  BERG_PANEL_ENABLE_ANIMATION_DELAY,
  BERG_PANEL_HORIZONTAL_CLASS,
  BERG_PANEL_NO_TRANSITION_CLASS,
  BERG_PANEL_PREVIEWING_CLASS,
  BERG_PANEL_RESIZE_DISABLED_CLASS,
  BERG_PANEL_RESIZING_CLASS,
  BERG_PANEL_SLOT_SIBLINGS,
  BERG_PANEL_TWO_DIMENSION_COLLECTION_DISTANCE,
  BERG_PANEL_VERTICAL_CLASS,
} from './panel-config-private';
import {
  BergPanelGestureEvent,
  BergPanelInputs,
  BergPanelResizeEvent,
  BergPanelSlot,
} from './panel-model';
import { validateSlot } from './panel-util-private';

export class BergPanelElement extends WebComponent<BergPanelInputs> {
  private backdropElement: HTMLElement;
  private layout = new BergLayoutElement();

  private timeouts = new Set<ReturnType<typeof setTimeout>>();
  private animationFrames = new Set<number>();
  private transitionIdleCallback?: number;
  private backdropRemovalTimeout?: ReturnType<typeof setTimeout>;
  private zIndexRemovalTimeout?: ReturnType<typeof setTimeout>;

  private canResize = (_: number) => true;

  private get isVertical() {
    return this.values.slot === 'bottom' || this.values.slot === 'top';
  }

  private resizeToggle$ = this.changes.slot.pipe(
    map((slot) => this.layout.resizeToggles[slot])
  );

  private resizeDisabled$ = combineLatest([
    this.changes.resizeDisabled,
    defer(() => this.layout.changes.resizeDisabled),
  ]).pipe(
    map(([resizeDisabled, layoutResizeDisabled]) => {
      return resizeDisabled || layoutResizeDisabled;
    })
  );

  private gesturesDisabled$ = combineLatest([
    this.changes.gesturesDisabled,
    defer(() => this.layout.changes.gesturesDisabled),
  ]).pipe(
    map(([gesturesDisabled, layoutGesturesDisabled]) => {
      return gesturesDisabled || layoutGesturesDisabled;
    })
  );

  private previewing$ = combineLatest([
    this.changes.slot,
    this.resizeDisabled$,
  ]).pipe(
    switchMap(([slot, resizeDisabled]) => {
      if (resizeDisabled) {
        return of(false);
      }

      return merge(
        this.layout.fromResizeTogglesEvent<MouseEvent>('mousemove', slot).pipe(
          withLatestFrom(this.resizeToggle$),
          map(([event, resizeToggle]) => {
            return this.checkResizeThreshold(event, resizeToggle);
          })
        ),
        this.layout
          .fromResizeTogglesEvent<MouseEvent>('mouseleave', slot)
          .pipe(map(() => false))
      );
    }),
    startWith(false),
    distinctUntilChanged(),
    share()
  );

  private delayedPreviewing$ = this.previewing$.pipe(
    switchMap((previewing) => {
      return of(previewing).pipe(
        delay(previewing ? this.layout.values.resizePreviewDelay : 0)
      );
    })
  );

  private startResizeEvent$ = this.previewing$.pipe(
    switchMap((previewing) => {
      return previewing
        ? fromEvent<MouseEvent>(document.documentElement, 'mousedown')
        : EMPTY;
    })
  );

  private stopResizeEvent$ = merge(
    fromEvent<MouseEvent>(document.documentElement, 'mouseup'),
    fromEvent<MouseEvent>(document.documentElement, 'mouseleave')
  );

  private resizing$ = merge(
    this.startResizeEvent$.pipe(map(() => true)),
    this.stopResizeEvent$.pipe(map(() => false))
  ).pipe(share(), startWith(false), distinctUntilChanged());

  private resizeEvent$ = this.startResizeEvent$.pipe(
    switchMap(() =>
      fromEvent<MouseEvent>(document.documentElement, 'mousemove').pipe(
        takeUntil(this.stopResizeEvent$)
      )
    ),
    debounceTime(0, animationFrameScheduler),
    map((event) => this.createResizeEvent(event)),
    share()
  );

  private collapsedAnimationEnd$ = this.attributeChanges$.pipe(
    // skip to avoid the replayed value
    switchMap(() => this.changes.collapsed.pipe(skip(1))),
    withLatestFrom(this.resizing$),
    switchMap(([_, resizing]) => {
      return timer(resizing ? 0 : BERG_PANEL_ANIMATION_DURATION).pipe(
        takeUntil(this.changes.collapsed.pipe(skip(1)))
      );
    })
  );

  private touchEvent$: Observable<TouchEvent | null> = fromEvent<TouchEvent>(
    document.body,
    'touchstart',
    {
      passive: true,
    }
  ).pipe(
    switchMap((event) => {
      if (!event.target) {
        return EMPTY;
      }

      if (this.hasScrollingAncestor(event.target as Node, this)) {
        return EMPTY;
      }

      const touch = event.touches[0];

      const zoneSize = this.values.collapsed
        ? BERG_PANEL_GESTURE_ZONE_SIZE
        : this.values.size;

      // Check if the touchstart is out of bounds.
      // If it is, ignore the rest of the gesture.
      if (this.slot === 'top') {
        if (this.layout.values.topInset > touch.clientY) {
          return EMPTY;
        }

        if (touch.clientY > zoneSize + this.layout.values.topInset) {
          return EMPTY;
        }
      } else if (this.slot === 'right') {
        const maxX =
          document.documentElement.clientWidth - this.layout.values.rightInset;

        if (touch.clientX > maxX) {
          return EMPTY;
        }

        if (touch.clientX < maxX - zoneSize) {
          return EMPTY;
        }
      } else if (this.slot === 'bottom') {
        const maxY =
          document.documentElement.clientHeight -
          this.layout.values.bottomInset;

        if (touch.clientY > maxY) {
          return EMPTY;
        }

        if (touch.clientY < maxY - zoneSize) {
          return EMPTY;
        }
      } else if (this.slot === 'left') {
        if (this.layout.values.leftInset > touch.clientX) {
          return EMPTY;
        }

        if (touch.clientX > zoneSize + this.layout.values.leftInset) {
          return EMPTY;
        }
      }

      const touchend$ = fromEvent<TouchEvent>(document.body, 'touchend', {
        passive: true,
      });

      return merge(
        touchend$.pipe(map(() => null)),
        fromEvent<TouchEvent>(event.target, 'touchmove', {
          passive: true,
        }).pipe(startWith(event))
      ).pipe(takeUntil(touchend$.pipe(delay(0))));
    })
  );

  private gestureEvent$ = this.gesturesDisabled$.pipe(
    switchMap((gesturesDisabled) => {
      if (gesturesDisabled) {
        return EMPTY;
      }

      return this.touchEvent$;
    }),
    scan(
      (acc, touchEvent) => {
        if (!touchEvent) {
          return null;
        }

        // Never interpret user scrolling gestures as panel gestures.
        if (this.hasScrollingAncestor(touchEvent.target as Node, this)) {
          return null;
        }

        if (!acc) {
          return {
            type: 'measure' as const,
            touchEvent,
          };
        }

        if (acc.type !== 'measure') {
          return null;
        }

        const collapseThreshold = Math.min(
          BERG_PANEL_COLLAPSE_GESTURE_THRESHOLD,
          this.values.size * BERG_PANEL_COLLAPSE_GESTURE_FRACTIONAL_THRESHOLD
        );

        const accTouch = acc.touchEvent.touches[0];
        const touch = touchEvent.touches[0];
        const expandThreshold = BERG_PANEL_EXPAND_GESTURE_THRESHOLD;

        if (!accTouch || !touch) {
          return null;
        }

        // Only check gestures that are perpendicular to the panel.
        const deltaX = touch.clientX - accTouch.clientX;
        const deltaY = touch.clientY - accTouch.clientY;
        const isPerpendicular = this.isVertical
          ? Math.abs(deltaX) < Math.abs(deltaY)
          : Math.abs(deltaY) < Math.abs(deltaX);

        if (!isPerpendicular) {
          return null;
        }

        if (this.slot === 'top') {
          if (this.values.collapsed) {
            if (touch.clientY - expandThreshold > accTouch.clientY) {
              return {
                type: 'expand' as const,
              };
            }
          } else {
            if (touch.clientY + collapseThreshold < accTouch.clientY) {
              return {
                type: 'collapse' as const,
              };
            }
          }
        } else if (this.slot === 'right') {
          if (this.values.collapsed) {
            if (touch.clientX + expandThreshold < accTouch.clientX) {
              return {
                type: 'expand' as const,
              };
            }
          } else {
            if (touch.clientX - collapseThreshold > accTouch.clientX) {
              return {
                type: 'collapse' as const,
              };
            }
          }
        } else if (this.slot === 'bottom') {
          if (this.values.collapsed) {
            if (touch.clientY + expandThreshold < accTouch.clientY) {
              return {
                type: 'expand' as const,
              };
            }
          } else {
            if (touch.clientY - collapseThreshold > accTouch.clientY) {
              return {
                type: 'collapse' as const,
              };
            }
          }
        } else if (this.slot === 'left') {
          if (this.values.collapsed) {
            if (touch.clientX - expandThreshold > accTouch.clientX) {
              return {
                type: 'expand' as const,
              };
            }
          } else {
            if (touch.clientX + collapseThreshold < accTouch.clientX) {
              return {
                type: 'collapse' as const,
              };
            }
          }
        }

        return acc;
      },
      null as BergPanelGestureEvent | null
    ),
    filter((event) => event !== null),
    distinctUntilChanged((a, b) => a.type === b.type)
  );

  constructor() {
    super(
      BERG_PANEL_DEFAULT_INPUTS,
      {
        slot: (value: string) => validateSlot(value),
        size: coerceNumberProperty,
        absolute: coerceBooleanProperty,
        collapsed: coerceBooleanProperty,
        resizeDisabled: coerceBooleanProperty,
        minSize: coerceNumberProperty,
        maxSize: coerceNumberProperty,
        animationDisabled: coerceBooleanProperty,
        hideBackdrop: coerceBooleanProperty,
        gesturesDisabled: coerceBooleanProperty,
      },
      {
        absolute: () => {
          this.updateBackdrop();
          this.layout.updateAbsolute(this.values.slot, this.values.absolute);
          const absoluteZIndex = `calc(var(--berg-layout-z-index-base, 0) + ${
            BERG_PANEL_BACKDROP_Z_INDEX + 1
          })`;

          if (this.values.absolute) {
            // the z-index is animated despite not being a transitioned property,
            // update z-index with disabled transitions to avoid flickering
            this.disableTransitions();
            this.style.setProperty('z-index', absoluteZIndex);

            this.scheduleAnimationFrame(() => {
              this.enableTransitions();
              this.classList.add(BERG_PANEL_ABSOLUTE_CLASS);
            });
          } else {
            this.classList.remove(BERG_PANEL_ABSOLUTE_CLASS);

            if (this.style.zIndex === absoluteZIndex) {
              if (this.zIndexRemovalTimeout) {
                clearTimeout(this.zIndexRemovalTimeout);
                this.timeouts.delete(this.zIndexRemovalTimeout);
                this.zIndexRemovalTimeout = undefined;
              }

              this.zIndexRemovalTimeout = this.scheduleTimeout(() => {
                this.zIndexRemovalTimeout = undefined;

                // Check that the panel is not absolute.
                // The absolute state could update during the timeout.
                if (!this.values.absolute) {
                  this.style.removeProperty('z-index');
                }
              }, BERG_PANEL_BACKDROP_ANIMATION_DURATION);
            }
          }
        },
        collapsed: () => {
          this.updateBackdrop();
          this.layout.updateCollapsed(this.values.slot, this.values.collapsed);

          if (this.values.collapsed) {
            this.classList.add(BERG_PANEL_COLLAPSED_CLASS);
          } else {
            this.classList.remove(BERG_PANEL_COLLAPSED_CLASS);
          }
        },
        size: () => this.updateSize(this.values['size']),
        minSize: () => this.updateSize(this.values['size']),
        maxSize: () => this.updateSize(this.values['size']),
        animationDisabled: () => {
          this.layout.updateAnimationDisabled(
            this.values.slot,
            this.values.animationDisabled
          );

          if (this.values.animationDisabled) {
            this.classList.add(BERG_PANEL_NO_TRANSITION_CLASS);
          } else {
            this.classList.remove(BERG_PANEL_NO_TRANSITION_CLASS);
          }
        },
        hideBackdrop: () => this.updateBackdrop(),
        slot: () => {
          this.classList.remove(...Object.values(BERG_PANEL_CLASSES_BY_SLOT));
          this.classList.add(BERG_PANEL_CLASSES_BY_SLOT[this.values.slot]);
          this.setAttribute('part', this.values.slot);

          if (this.backdropElement) {
            this.backdropElement.classList.remove(
              ...BERG_PANEL_SLOTS.map((slot) => this.getBackdropClassName(slot))
            );

            this.backdropElement.classList.add(
              this.getBackdropClassName(this.values.slot)
            );
          }

          if (!this.isVertical) {
            this.classList.add(BERG_PANEL_VERTICAL_CLASS);
          } else {
            this.classList.remove(BERG_PANEL_VERTICAL_CLASS);
          }

          if (this.isVertical) {
            this.classList.add(BERG_PANEL_HORIZONTAL_CLASS);
          } else {
            this.classList.remove(BERG_PANEL_HORIZONTAL_CLASS);
          }
        },
        resizeDisabled: () => {
          if (this.values.resizeDisabled) {
            this.classList.add(BERG_PANEL_RESIZE_DISABLED_CLASS);
          } else {
            this.classList.remove(BERG_PANEL_RESIZE_DISABLED_CLASS);
          }
        },
      },
      BERG_PANEL_INPUT_BY_ATTRIBUTE
    );
  }

  private showBackdrop(): void {
    if (this.values.hideBackdrop) {
      return;
    }

    const backdrop = this.getBackdropElement();

    if (this.backdropRemovalTimeout) {
      clearTimeout(this.backdropRemovalTimeout);
      this.backdropRemovalTimeout = undefined;
    }

    if (!this.layout.shadowRoot) {
      return;
    }

    if (!this.layout.shadowRoot.contains(backdrop)) {
      this.layout.shadowRoot.appendChild(backdrop);
    }

    if (this.values.animationDisabled) {
      backdrop.style.opacity = '1';
    } else {
      this.scheduleAnimationFrame(() => (backdrop.style.opacity = '1'));
    }

    this.backdropElement.style.pointerEvents = 'auto';
  }

  private hideBackdrop(): void {
    const backdrop = this.getBackdropElement();

    if (!this.layout.shadowRoot || !this.layout.shadowRoot.contains(backdrop)) {
      return;
    }

    this.backdropElement.style.opacity = '0';
    this.backdropElement.style.pointerEvents = 'none';

    if (this.values.animationDisabled) {
      this.layout.shadowRoot.removeChild(backdrop);
    } else {
      if (this.backdropRemovalTimeout) {
        clearTimeout(this.backdropRemovalTimeout);
        this.timeouts.delete(this.backdropRemovalTimeout);
        this.backdropRemovalTimeout = undefined;
      }

      this.backdropRemovalTimeout = this.scheduleTimeout(() => {
        this.backdropRemovalTimeout = undefined;

        if (
          // Check that the panel is not absolute.
          // The absolute state could update during the timeout.
          !this.values.absolute &&
          this.layout.shadowRoot?.contains(backdrop)
        ) {
          this.layout.shadowRoot.removeChild(backdrop);
        }
      }, BERG_PANEL_BACKDROP_ANIMATION_DURATION);
    }
  }

  private updateBackdrop(): void {
    if (this.values.absolute && !this.values.collapsed) {
      this.showBackdrop();
    } else {
      this.hideBackdrop();
    }
  }

  private getBackdropElement(): HTMLElement {
    if (!this.backdropElement) {
      this.backdropElement = document.createElement('div');
      this.backdropElement.classList.add('berg-panel-backdrop');
      this.backdropElement.classList.add(
        `berg-panel-${this.values.slot}-backdrop`
      );

      const style = this.backdropElement.style;
      style.transition = `opacity ${BERG_PANEL_BACKDROP_ANIMATION_DURATION}ms ease-in`;
      style.position = 'fixed';
      style.cursor = 'pointer';
      style.opacity = '0';
      style.top = 'var(--berg-layout-top-inset)';
      style.right = 'var(--berg-layout-right-inset)';
      style.bottom = 'var(--berg-layout-bottom-inset)';
      style.left = 'var(--berg-layout-left-inset)';
      style.background = 'var(--berg-panel-backdrop-background)';
      style.zIndex = `calc(var(--berg-layout-z-index-base, 0) + ${BERG_PANEL_BACKDROP_Z_INDEX})`;

      // non-standard property to disable tap highlights
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (style as any).webkitTapHighlightColor = 'rgba(0, 0, 0, 0)';
    }

    return this.backdropElement;
  }

  private subscribeToBackdropClicks(): void {
    fromEvent<MouseEvent>(this.getBackdropElement(), 'click')
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe((event) => {
        if (!this.values.absolute) {
          return;
        }

        this.dispatchEvent(
          new CustomEvent('backdropClicked', { detail: event })
        );
      });
  }

  private disableTransitions(): void {
    this.layout.classList.add(BERG_LAYOUT_NO_TRANSITION_CLASS);
  }

  private enableTransitions(): void {
    this.layout.classList.remove(BERG_LAYOUT_NO_TRANSITION_CLASS);
  }

  private temporarilyDisableTransitions(): void {
    this.scheduleAnimationFrame(() => {
      this.disableTransitions();

      if ('requestIdleCallback' in window) {
        this.transitionIdleCallback = requestIdleCallback(() => {
          this.transitionIdleCallback = undefined;
          this.enableTransitions();
        });
      }

      // use a timeout as a fallback if the browser never idles
      this.scheduleTimeout(
        () => this.enableTransitions(),
        BERG_PANEL_ENABLE_ANIMATION_DELAY
      );
    });
  }

  private subscribeToCollapsed(): void {
    this.collapsedAnimationEnd$
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe(() => {
        if (this.values.collapsed) {
          this.dispatchEvent(new CustomEvent('afterCollapsed'));
        } else {
          this.dispatchEvent(new CustomEvent('afterExpanded'));
        }
      });
  }

  private subscribeToResizing(): void {
    this.resizing$
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe((resizing) => {
        if (resizing) {
          this.classList.add(BERG_PANEL_RESIZING_CLASS);
        } else {
          this.classList.remove(BERG_PANEL_RESIZING_CLASS);
        }
      });

    this.delayedPreviewing$
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe((previewing) => {
        if (previewing) {
          this.classList.add(BERG_PANEL_PREVIEWING_CLASS);
        } else {
          this.classList.remove(BERG_PANEL_PREVIEWING_CLASS);
        }
      });

    this.resizeEvent$
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe((resizedSize) => {
        if (this.canResize(resizedSize.size)) {
          this.updateSize(resizedSize.size);
        }

        this.updateCanResize(resizedSize.size);

        this.dispatchEvent(
          new CustomEvent('resized', {
            detail: resizedSize,
          })
        );
      });

    combineLatest([this.previewing$, this.resizing$])
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe(([previewing, resizing]) => {
        const resizeClass = 'berg-layout-resizing';
        const directionalResizeClass = this.isVertical
          ? BERG_LAYOUT_RESIZING_VERTICAL_CLASS
          : BERG_LAYOUT_RESIZING_HORIZONTAL_CLASS;

        if (previewing || resizing) {
          this.layout.classList.add(directionalResizeClass, resizeClass);
        } else {
          this.layout.classList.remove(directionalResizeClass, resizeClass);
        }
      });

    combineLatest([
      this.changes.slot.pipe(
        filter((slot) => slot === this.currentInputs.slot),
        startWith(this.values.slot),
        pairwise()
      ),
      this.resizeDisabled$,
    ])
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe(([[previousSlot, currentSlot], resizeDisabled]) => {
        const currentResizeToggle = this.layout.resizeToggles[currentSlot];

        if (resizeDisabled) {
          if (this.contains(currentResizeToggle)) {
            this.removeChild(currentResizeToggle);
          }
        } else {
          this.appendChild(currentResizeToggle);
        }

        const previousResizeToggle = this.layout.resizeToggles[previousSlot];

        if (
          previousSlot !== currentSlot &&
          this.contains(previousResizeToggle)
        ) {
          this.removeChild(this.layout.resizeToggles[previousSlot]);
        }
      });
  }

  private subscribeToGestures() {
    this.gestureEvent$
      .pipe(takeUntil(this.disconnectedSub))
      .subscribe((gestureEvent) => {
        this.dispatchEvent(
          new CustomEvent('gestured', {
            detail: gestureEvent,
          })
        );
      });
  }

  private updateCanResize(currentSize: number): void {
    // avoid using getBoundingClient, since it has floating accuracy and `currentSize` integer accuracy.
    const size = this.isVertical ? this.offsetHeight : this.offsetWidth;

    this.canResize = (nextSize: number) => {
      const layoutSize = this.isVertical
        ? this.layout.getLayoutWidth()
        : this.layout.getLayoutHeight();

      const siblingSlot = BERG_PANEL_SLOT_SIBLINGS[this.values.slot];
      const siblingSize = this.layout.getSlotSize(siblingSlot);

      const maxSize =
        layoutSize -
        siblingSize -
        this.layout.values.resizeToggleSize -
        this.layout.values.contentMinSize;

      if (nextSize > currentSize && nextSize > maxSize) {
        return false;
      }

      // The resizing worked, allow the next resize event.
      if (currentSize === size) {
        return true;
      }

      // The resizing was too large, only allow smaller resizes.
      if (currentSize > size) {
        return nextSize < size;
      }

      return nextSize > size;
    };
  }

  private createResizeEvent(event: MouseEvent): BergPanelResizeEvent {
    const create = (size: number) => {
      return {
        event,
        size,
      };
    };

    const inset = this.layout.getSlotInset(this.values.slot);

    if (this.slot === 'top') {
      return create(event.clientY - inset);
    }

    if (this.slot === 'left') {
      return create(event.clientX - inset);
    }

    if (this.slot === 'bottom') {
      return create(
        document.documentElement.clientHeight - inset - event.clientY
      );
    }

    if (this.slot === 'right') {
      return create(
        document.documentElement.clientWidth - inset - event.clientX
      );
    }

    return create(0);
  }

  private checkResizeThreshold(
    event: MouseEvent,
    resizeToggle: HTMLElement | null
  ): boolean {
    if (resizeToggle === null) {
      return false;
    }

    if (event.target === resizeToggle) {
      return true;
    }

    if (!this.layout.values.resizeTwoDimensions) {
      return false;
    }

    let mouse = 0;
    let origin = 0;

    const { x, y, width, height } = resizeToggle.getBoundingClientRect();

    if (width === 0 || height === 0) {
      return false;
    }

    if (this.slot === 'bottom') {
      mouse = event.pageY;
      origin = y;
    } else if (this.slot === 'left') {
      mouse = event.pageX;
      origin = x + width;
    } else if (this.slot === 'top') {
      mouse = event.pageY;
      origin = height + y;
    } else if (this.slot === 'right') {
      mouse = event.pageX;
      origin = x;
    }

    return (
      BERG_PANEL_TWO_DIMENSION_COLLECTION_DISTANCE > Math.abs(origin - mouse)
    );
  }

  private hasScrollingAncestor(
    target: Node,
    rootElement: HTMLElement
  ): boolean {
    let current: Node | null = target;

    while (current && current !== rootElement.parentNode) {
      if (current instanceof HTMLElement) {
        if (current.scrollTop > 0 && this.isVertical) {
          return true;
        }

        if (current.scrollLeft > 0 && !this.isVertical) {
          return true;
        }
      }

      current = current.parentNode;
    }

    return false;
  }

  private findLayoutElement(): BergLayoutElement {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let elem: HTMLElement | null = this;

    const layoutTagName = BERG_LAYOUT_TAG_NAME.toUpperCase();

    while (elem) {
      if (elem.tagName === layoutTagName) {
        return elem as BergLayoutElement;
      }

      elem = elem.parentElement;
    }

    throw new Error(
      `<${BERG_PANEL_TAG_NAME}> could not find a parent <${BERG_LAYOUT_TAG_NAME}> element`
    );
  }

  private updateSize(size: number): void {
    if (this.values.minSize && size < this.values.minSize) {
      size = this.values.minSize;
    }

    if (this.values.maxSize && size > this.values.maxSize) {
      size = this.values.maxSize;
    }

    this.layout.updateSize(this.values.slot, size);
  }

  private scheduleTimeout(
    callback: () => void,
    delay: number
  ): ReturnType<typeof setTimeout> {
    const timeout = setTimeout(() => {
      this.timeouts.delete(timeout);
      callback();
    }, delay);

    this.timeouts.add(timeout);

    return timeout;
  }

  private scheduleAnimationFrame(callback: () => void): void {
    const frame = requestAnimationFrame(() => {
      this.animationFrames.delete(frame);
      callback();
    });

    this.animationFrames.add(frame);
  }

  private getBackdropClassName(slot: BergPanelSlot): string {
    return `${BERG_PANEL_CLASSES_BY_SLOT[slot]}-backdrop`;
  }

  override connectedCallback(): void {
    super.connectedCallback();

    this.layout = this.findLayoutElement();
    this.temporarilyDisableTransitions();

    this.classList.add(BERG_PANEL_CLASS);
    this.subscribeToResizing();
    this.subscribeToCollapsed();
    this.subscribeToGestures();
    this.subscribeToBackdropClicks();

    const shadowRoot = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    shadowRoot.innerHTML = `
      <style>
        .berg-panel-overflow {
          overflow: auto;
          overscroll-behavior: contain;
          height: 100%;
          width: 100%;
        }
      </style>

      <div class="berg-panel-overflow" part="overflow">
        <div part="content">
          <slot></slot>
        </div>
      </div>`;

    this.afterConnectedCallback();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();

    this.canResize = () => true;

    this.layout.updateSize(this.values.slot, 0);
    this.layout.updateAbsolute(this.values.slot, false);
    this.layout.updateCollapsed(this.values.slot, false);
    this.layout.updateAnimationDisabled(this.values.slot, false);

    this.backdropElement?.remove();

    const resizeToggle = this.layout.resizeToggles[this.values.slot];

    if (this.contains(resizeToggle)) {
      resizeToggle.remove();
    }

    this.classList.remove(
      BERG_PANEL_PREVIEWING_CLASS,
      BERG_PANEL_RESIZING_CLASS
    );

    this.enableTransitions();

    for (const timeout of this.timeouts) {
      clearTimeout(timeout);
    }

    this.timeouts.clear();
    this.backdropRemovalTimeout = undefined;
    this.zIndexRemovalTimeout = undefined;

    for (const frame of this.animationFrames) {
      cancelAnimationFrame(frame);
    }

    this.animationFrames.clear();

    if (this.transitionIdleCallback !== undefined) {
      cancelIdleCallback(this.transitionIdleCallback);
      this.transitionIdleCallback = undefined;
    }
  }

  static get observedAttributes(): string[] {
    return Object.values(BERG_PANEL_ATTRIBUTE_BY_INPUT);
  }
}

if (
  typeof customElements !== 'undefined' &&
  !customElements.get(BERG_PANEL_TAG_NAME)
) {
  customElements.define(BERG_PANEL_TAG_NAME, BergPanelElement);
}
