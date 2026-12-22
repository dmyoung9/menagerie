import { Component, createRef, type ComponentPropsWithoutRef } from 'react';

type Props = ComponentPropsWithoutRef<'div'> & {
  order: readonly string[];
  surface: 'grid' | 'timeline';
  paused?: boolean;
};

type Snapshot = Map<string, DOMRect>;

const duration = 500;
const easing = 'cubic-bezier(0.2, 0.75, 0.3, 1)';
const marker = '[data-make-room-item]';

// Read the old positions immediately before React changes the DOM. Content-only
// polling keeps the same order, so it neither reads layout nor restarts motion.
export class MakeRoom extends Component<
  Props,
  Record<string, never>,
  Snapshot | null
> {
  private root = createRef<HTMLDivElement>();
  private animations = new Map<Element, Animation>();
  private preference?: MediaQueryList;

  componentDidMount() {
    this.preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.preference.addEventListener('change', this.stop);
    document.addEventListener('visibilitychange', this.stop);
    if (this.props.surface === 'grid' && this.enabled()) this.play(new Map());
  }

  componentWillUnmount() {
    this.preference?.removeEventListener('change', this.stop);
    document.removeEventListener('visibilitychange', this.stop);
    this.stop();
  }

  getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    const { order } = this.props;
    if (
      !this.enabled() ||
      (order.length === previous.order.length &&
        order.every((id, index) => id === previous.order[index]))
    )
      return null;

    return new Map(
      this.items().map((item) => [
        item.dataset.makeRoomItem!,
        item.getBoundingClientRect(),
      ]),
    );
  }

  componentDidUpdate(
    _previous: Props,
    _state: unknown,
    before: Snapshot | null,
  ) {
    if (before && this.enabled()) this.play(before);
    else if (this.props.paused) this.stop();
  }

  private enabled() {
    return (
      !this.props.paused &&
      !this.preference?.matches &&
      document.visibilityState === 'visible' &&
      typeof Element.prototype.animate === 'function'
    );
  }

  private items() {
    return Array.from(
      this.root.current?.querySelectorAll<HTMLElement>(marker) ?? [],
    ).filter((item) => item.closest('[data-make-room]') === this.root.current);
  }

  private revealFocused = (event: React.FocusEvent<HTMLDivElement>) => {
    const item = event.target.closest(marker);
    if (item) this.animations.get(item)?.cancel();
  };

  private stop = () => {
    this.animations.forEach((animation) => animation.cancel());
    this.animations.clear();
  };

  private play(before: Snapshot) {
    this.stop();
    const grid = this.props.surface === 'grid';
    const focused = document.activeElement;
    // Batch reads before attaching animations so later items see their real slots.
    const targets = this.items().flatMap((element) => {
      if (focused && element.contains(focused)) return [];
      const now = element.getBoundingClientRect();
      const old = before.get(element.dataset.makeRoomItem!);
      const nearViewport = (rect: DOMRect) =>
        rect.bottom >= 0 && rect.top <= window.innerHeight;
      if (!nearViewport(now) && (!old || !nearViewport(old))) return [];
      if (!old) {
        // Move new content without fading its text and badges into the background.
        return [
          {
            element,
            frames: [
              {
                transform: grid
                  ? 'translateY(7px) scale(0.75)'
                  : 'translateY(-7px)',
              },
              {
                transform: grid ? 'translateY(0) scale(1)' : 'translateY(0)',
              },
            ],
          },
        ];
      }
      const x = grid
        ? old.left + old.width / 2 - (now.left + now.width / 2)
        : 0;
      const y = old.top + old.height / 2 - (now.top + now.height / 2);
      if (Math.abs(x) + Math.abs(y) < 1) return [];
      return [
        {
          element,
          frames: [
            { transform: `translate(${x}px, ${y}px)` },
            { transform: 'translate(0, 0)' },
          ],
        },
      ];
    });
    targets.forEach(({ element, frames }, index) => {
      const animation = element.animate(frames, {
        duration,
        easing,
        fill: 'backwards',
        delay: grid ? Math.min(index, 6) * 12 : 0,
      });
      this.animations.set(element, animation);
      const clear = () => {
        if (this.animations.get(element) === animation)
          this.animations.delete(element);
      };
      animation.onfinish = clear;
      animation.oncancel = clear;
    });
  }

  render() {
    const { order: _order, paused: _paused, surface, ...props } = this.props;
    return (
      <div
        {...props}
        data-make-room={surface}
        ref={this.root}
        onFocusCapture={this.revealFocused}
      />
    );
  }
}
