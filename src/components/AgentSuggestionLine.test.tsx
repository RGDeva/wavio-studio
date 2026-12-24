import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { AgentSuggestionLine } from './AgentSuggestionLine';

it('renders one fill-only suggestion line with a dismiss control and no run affordance', () => {
  const html = renderToStaticMarkup(<AgentSuggestionLine text="New bounce in Night Drive: v3.wav. Check it?" command="Check the latest mix"
    title="Studio saw v3.wav land in an export folder. Fill in “Check the latest mix”" dismissLabel="Dismiss hint" onFill={() => {}} onDismiss={() => {}} />);
  expect(html).toContain('New bounce in Night Drive: v3.wav. Check it?');
  expect(html).toContain('aria-label="Dismiss hint"');
  expect(html).toContain('Fill in “Check the latest mix”');
  expect(html.match(/<button/g)).toHaveLength(2);
  expect(html).not.toContain('type="submit"');
});

it('keeps a long measured hint on one truncating line so it never pushes the composer down', () => {
  const text = 'New bounce in Glass Harbor: Mix v3.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs. Details?';
  const html = renderToStaticMarkup(<AgentSuggestionLine text={text} command="Check the latest mix"
    title="Studio saw Mix v3.wav land in an export folder for Glass Harbor. Measured on this computer after the render finished. Fill in “Check the latest mix”"
    dismissLabel="Dismiss hint" onFill={() => {}} onDismiss={() => {}} />);
  expect(html).toContain(text);
  const fill = html.match(/<button[^>]*>/)![0];
  // min-w-0 lets the flex item shrink so truncate can cut it; the dismiss control keeps its size.
  expect(fill).toContain('truncate');
  expect(fill).toContain('min-w-0');
  expect(fill).toContain('Measured on this computer');
  expect(html).toContain('shrink-0');
});
