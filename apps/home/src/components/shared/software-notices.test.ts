import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { HomeFooter } from './HomeFooter';

it('links to the public software notices in both footer layouts', () => {
  for (const compact of [true, false]) {
    const footer = renderToStaticMarkup(createElement(HomeFooter, { compact }));
    expect(footer).toContain('href="/third-party-notices.txt"');
    expect(footer).toContain('href="/dependency-licenses.txt"');
  }
});

it('supplies the icon notices and matching version and license information for the browser libraries', () => {
  const app = new URL('../../../', import.meta.url);
  const notices = readFileSync(new URL('public/third-party-notices.txt', app), 'utf8');
  expect(notices).toContain('Lucide Icons and Contributors');
  expect(notices).toContain('Cole Bemis');
  expect(notices).toContain('ISC License');
  expect(notices).toContain('MIT License');
  const lock = readFileSync(new URL('../../pnpm-lock.yaml', app), 'utf8');
  const elk = realpathSync(new URL('node_modules/elkjs', app));
  const react = realpathSync(new URL('node_modules/@cloudflare/realtimekit-react', app));
  const core = join(react, '../realtimekit');
  for (const [dir, file] of [[elk, 'LICENSE.md'], [react, 'LICENSE'], [core, 'LICENSE.txt']] as const) {
    const { name, version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    expect(notices).toContain(`${name} ${version}`);
    expect(notices).toContain(readFileSync(join(dir, file), 'utf8').trim());
    const integrity = lock.split(name + '@' + version)[1]?.match(/integrity: (sha512-[^}]+)/)?.[1];
    expect(integrity).toBeDefined();
    expect(notices).toContain(integrity);
    if (dir === elk) {
      expect(notices).toContain(`github.com/kieler/elkjs/tree/${version}`);
      expect(notices).toContain('github.com/eclipse-elk/elk/tree/v0.12.0');
    }
  }
});

it('identifies Linux server components independently of browser dependencies', () => {
  const app = new URL('../../../', import.meta.url);
  const notices = readFileSync(new URL('public/third-party-notices.txt', app), 'utf8');
  expect(notices).toContain('/native-image-notices.txt');
  const native = readFileSync(new URL('public/native-image-notices.txt', app), 'utf8');
  const lock = readFileSync(new URL('../../pnpm-lock.yaml', app), 'utf8');
  for (const name of ['sharp', '@img/sharp-libvips-linux-x64', '@img/sharp-libvips-linuxmusl-x64']) {
    const version = native.split(name + ' ')[1]?.match(/^\d+\.\d+\.\d+/)?.[0];
    expect(version).toBeDefined();
    expect(lock.includes(name + '@' + version + (name.startsWith('@') ? "':" : ':'))).toBe(true);
    if (name === 'sharp') continue;
    // Platform packages can be omitted by pnpm on other systems.
    const installed = new URL('../../node_modules/.pnpm/' + name.replace('/', '+') + '@' + version + '/node_modules/' + name + '/', app);
    if (!existsSync(installed)) continue;
    const versions = JSON.parse(readFileSync(new URL('versions.json', installed), 'utf8'));
    const lib = readFileSync(new URL('lib/libvips-cpp.so.' + versions.vips, installed));
    expect(native).toContain(createHash('sha256').update(lib).digest('hex'));
    for (const [component, value] of Object.entries(versions)) expect(native).toContain(component + ' ' + value);
    expect(native).toContain(readFileSync(new URL('README.md', installed), 'utf8').split('## Licensing')[1]!.trim());
  }
});
