// Test-only page for the local agent-runtime fixture. No handlers or issuer
// decisions are simulated here. The same Home component talks to the fixture.
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

export async function compileEmailDemoPage(session = 'synthetic-credential-session', { onConnect = false } = {}) {
  if (typeof session !== 'string' || !session || /\s/.test(session)) throw Error('Synthetic session required');
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { useEffect, useState } from 'react';
        import { SectionShell } from './src/components/portal/SectionShell';
        import { FederatedCredentials } from './src/components/portal/FederatedCredentials';

        function TestMailbox() {
          const [message, setMessage] = useState('');
          const [expires, setExpires] = useState(0);
          useEffect(() => {
            if (!expires) return;
            const timer = setTimeout(() => setMessage('Code expired. Request another code.'), expires - Date.now());
            return () => clearTimeout(timer);
          }, [expires]);
          async function viewCode() {
            setMessage('');
            try {
              const response = await fetch('/test-mailbox', { method: 'GET', redirect: 'manual', cache: 'no-store' });
              if (!response.ok) throw Error();
              const {code, expiresInMs} = await response.json();
              if (typeof code === 'string' && /^[0-9]{8}$/.test(code) && expiresInMs > 0) {
                setExpires(Date.now()+expiresInMs);
                setMessage(code);
              } else {
                setExpires(0);
                setMessage('No active code. Request another code.');
              }
            } catch { setMessage('Test inbox unavailable.'); }
          }
          return <aside className="manage-card" aria-label="Test mailbox" style={{marginBottom:'1rem'}}>
            <strong>Test mailbox</strong> · one@example.invalid
            <p>Choose View code and enter the eight digits below.</p>
            <button type="button" className="btn-ghost" onClick={viewCode}>View code</button>{' '}
            <output aria-label="Test code" style={{fontVariantNumeric:'tabular-nums'}}>{message}</output>
          </aside>;
        }
        function Demo() {
          return <SectionShell title="Credentials" description="This local test uses a simulated inbox. No real email is sent.">
            <FederatedCredentials onConnect={${onConnect === true}} token={${JSON.stringify(session)}} fixedMailbox={{
              address:'one@example.invalid',
              instructions:'This demo uses the test address below. Choose Send one code to open the test mailbox on this page.',
              inbox:<TestMailbox />,
            }} />
          </SectionShell>;
        }
        if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
          createRoot(document.getElementById('root')).render(<Demo />);
        }
      `,
    },
    platform: 'browser', bundle: true, minify: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const css = await Promise.all(['app/globals.css', 'src/components/shared/ui/ui.css']
    .map(path => readFile(new URL(path, home), 'utf8')));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Local federation email demonstration</title>
    <style>${css.join('\n')}body{margin:auto;padding:1rem;max-width:44rem;font-family:system-ui,sans-serif}</style>
    </head><body><main id="root"></main><script>${outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}
