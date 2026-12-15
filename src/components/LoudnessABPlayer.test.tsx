import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoudnessABPlayer } from './LoudnessABPlayer';

type Effect = () => void | (() => void);
const hooks = vi.hoisted(() => ({
  states: [] as unknown[], refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<readonly unknown[]>, pending: [] as Effect[],
  cleanups: new Map<number, () => void>(), state: 0, ref: 0, effect: 0,
}));

vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState(value: unknown) {
    const i = hooks.state++;
    if (!(i in hooks.states)) hooks.states[i] = value;
    return [hooks.states[i], (next: unknown) => { hooks.states[i] = next; }];
  },
  useRef(value: unknown) {
    return hooks.refs[hooks.ref++] ??= { current: value };
  },
  useEffect(effect: Effect, deps: readonly unknown[]) {
    const i = hooks.effect++;
    if (hooks.effects[i]?.every((dep, j) => Object.is(dep, deps[j]))) return;
    hooks.effects[i] = deps;
    hooks.pending.push(() => {
      hooks.cleanups.get(i)?.();
      const cleanup = effect();
      if (cleanup) hooks.cleanups.set(i, cleanup);
    });
  },
}));

const versions = ['mix', 'master', 'alternate'].map(id => ({ id, label: id, url: `wavi-media://asset/project/${id}` }));
type Element = ReactElement<{
  children?: ReactNode; role?: string; 'aria-label'?: string; 'aria-checked'?: boolean; 'aria-pressed'?: boolean;
  value?: string; disabled?: boolean; onClick?: () => void; onChange?: (event: { target: { value: string } }) => void;
  onLoadedMetadata?: (event: { currentTarget: unknown }) => void;
  onKeyDown?: (event: { key: string; target: { matches: () => boolean }; preventDefault: () => void }) => void;
}, string>;

function elements(node: ReactNode, type: string): Element[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<Element['props']>(child)) return [];
    return [...(child.type === type ? [child as Element] : []), ...elements(child.props.children, type)];
  });
}

function render() {
  hooks.state = hooks.ref = hooks.effect = 0;
  const player = LoudnessABPlayer({ versions });
  const [selectors, transport] = Children.toArray(player.props.children) as ReactElement[];
  const Transport = transport.type as (props: unknown) => ReactElement;
  return { selectors, transport: Transport(transport.props) as Element };
}

function flushEffects() {
  for (const effect of hooks.pending.splice(0)) effect();
}

afterEach(() => {
  hooks.cleanups.forEach(cleanup => cleanup());
  hooks.cleanups.clear();
  hooks.states.length = hooks.refs.length = hooks.effects.length = hooks.pending.length = 0;
  vi.unstubAllGlobals();
});

describe('LoudnessABPlayer', () => {
  it('shows two distinct selectors and an honest state for one version', () => {
    const html = renderToStaticMarkup(<LoudnessABPlayer versions={versions.slice(0, 2)} />);
    expect(html).toContain('Version A');
    expect(html).toContain('Version B');
    expect(html).toContain('Comparison timeline');
    expect(renderToStaticMarkup(<LoudnessABPlayer versions={versions.slice(0, 1)} />))
      .toContain('Two playable versions are needed');
    const { selectors } = render();
    const [a, b] = elements(selectors, 'select');
    expect(a.props.value).toBe('mix');
    expect(b.props.value).toBe('master');
    b.props.onChange?.({ target: { value: 'alternate' } });
    expect(elements(render().selectors, 'select')[1].props.value).toBe('alternate');
  });

  it('reads local media by IPC, matches loudness, and switches synchronized decks with a 25 ms gain ramp', async () => {
    const ramp = vi.fn();
    const start = vi.fn();
    const sampleRate = 48000;
    const pcm = Float32Array.from({ length: sampleRate }, (_, i) => 0.25 * Math.sin(2 * Math.PI * i / 48));
    const fetch = vi.fn();
    const readMediaBuffer = vi.fn(async (url: string) => Uint8Array.of(url.endsWith('mix') ? 1 : 2).buffer);
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { waviAPI: { readMediaBuffer } });
    vi.stubGlobal('AudioContext', class {
      currentTime = 0;
      destination = {};
      close = vi.fn(async () => {});
      resume = vi.fn(async () => {});
      decodeAudioData = async (bytes: ArrayBuffer) => ({
        numberOfChannels: 1, duration: 1, sampleRate,
        getChannelData: () => new Uint8Array(bytes)[0] === 1 ? pcm : pcm.map(value => value / 2),
      });
      createBufferSource = () => ({ connect: vi.fn(), disconnect: vi.fn(), start, stop: vi.fn() });
      createGain = () => ({
        connect: vi.fn(), disconnect: vi.fn(),
        gain: { setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(), linearRampToValueAtTime: ramp },
      });
    });
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    render();
    flushEffects();
    await new Promise<void>(resolve => setImmediate(resolve));
    let controls = render().transport;
    flushEffects();
    expect(readMediaBuffer.mock.calls).toEqual([[versions[0].url], [versions[1].url]]);
    expect(fetch).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(controls)).not.toContain('Loudness match unavailable');
    const button = (query: (props: Element['props']) => boolean) =>
      elements(controls, 'button').find(node => query(node.props))!.props;
    expect(button(props => props.role === 'switch')['aria-checked']).toBe(true);
    controls.props.onKeyDown?.({ key: ' ', target: { matches: () => false }, preventDefault: vi.fn() });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(start.mock.calls).toEqual([[0.012, 0, 1], [0.012, 0, 1]]);
    controls = render().transport;
    controls.props.onKeyDown?.({ key: 'b', target: { matches: () => false }, preventDefault: vi.fn() });
    controls = render().transport;
    flushEffects();
    expect(button(props => props.children === 'B')['aria-pressed']).toBe(true);
    expect(ramp.mock.calls).toEqual([[0, 0.025], [1, 0.025]]);
    button(props => props.role === 'switch').onClick?.();
    expect(elements(render().transport, 'button').find(node => node.props.role === 'switch')?.props['aria-checked']).toBe(false);
  });

  it.each(['blocked fetch', 'denied IPC read'])('falls back after a %s and preserves the native playhead', async (failure) => {
    const fetch = vi.fn(async () => { throw new TypeError('CORS blocked'); });
    vi.stubGlobal('fetch', fetch);
    if (failure === 'denied IPC read') {
      vi.stubGlobal('window', { waviAPI: { readMediaBuffer: vi.fn(async () => null) } });
    }
    vi.stubGlobal('AudioContext', class { state = 'suspended'; close = vi.fn(async () => {}); });
    render();
    flushEffects();
    await new Promise<void>(resolve => setImmediate(resolve));
    const { transport } = render();
    expect(renderToStaticMarkup(transport)).toContain('Loudness match unavailable');
    if (failure === 'denied IPC read') expect(fetch).not.toHaveBeenCalled();
    const media = { src: '', duration: 30, currentTime: 0, readyState: 1, removeAttribute: vi.fn(), load: vi.fn(), pause: vi.fn(), play: vi.fn(async () => {}) };
    const native = elements(transport, 'audio')[0];
    (native as unknown as { ref: { current: typeof media } }).ref.current = media;
    flushEffects();
    expect(media.src).toBe(versions[0].url);
    elements(transport, 'button').find(node => node.props['aria-label'] === 'Play comparison')?.props.onClick?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    media.currentTime = 12;
    const playing = render().transport;
    elements(playing, 'button').find(node => node.props.children === 'B')?.props.onClick?.();
    expect(media.src).toBe(versions[1].url);
    media.currentTime = 0;
    native.props.onLoadedMetadata?.({ currentTarget: media });
    expect(media.currentTime).toBe(12);
    expect(media.play).toHaveBeenCalledTimes(2);
  });
});
