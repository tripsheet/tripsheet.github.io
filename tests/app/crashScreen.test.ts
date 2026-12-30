// STO-17: a screen that throws while rendering. The tests have no DOM, so the boundary's steps are called as React calls them.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { CrashBoundary } from '../../src/app/CrashScreen';

afterEach(() => vi.unstubAllGlobals());

it('a screen that throws gives way to a message, a backup and a way home; going to another screen shows the app again', () => {
  vi.stubGlobal('window', new EventTarget());
  let broken = true;
  const Screen = () => { if (broken) throw new Error('<b>bad row</b>'); return createElement('p', null, 'Work days'); };
  const boundary = new CrashBoundary({ children: createElement(Screen) });
  boundary.setState = (s) => { Object.assign(boundary.state, s); };
  const show = (): string => renderToStaticMarkup(boundary.render());
  boundary.componentDidMount();

  let thrown: unknown;
  try { show(); } catch (e) { thrown = e; }
  boundary.state = CrashBoundary.getDerivedStateFromError(thrown);
  const html = show();
  expect(html).toContain('This screen stopped working');
  expect(html).toContain('&lt;b&gt;bad row&lt;/b&gt;');
  expect(html).toContain('Download full backup');
  expect(html).toContain('<a href="#"');

  broken = false;
  window.dispatchEvent(new Event('hashchange'));
  expect(show()).toBe('<p>Work days</p>');
});
