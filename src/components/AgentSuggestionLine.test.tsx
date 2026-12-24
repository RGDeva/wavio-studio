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
