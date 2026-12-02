import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REQUIRED_SECRETS, TEXT_BINDING_FAIL, TEXT_BINDING_LIMIT, TEXT_BINDING_WARN, readDeclarations, textBindingFinding, wranglerVars } from './estate-shape.mts';

test('Cloudflare\'s 128 text bindings: an env within 3 fails the shape, within 8 warns, with the count (the 2026-12-02 faithnet refusal, code 10055)', () => {
  assert.equal(TEXT_BINDING_LIMIT, 128);
  assert.equal(TEXT_BINDING_WARN, 8);
  assert.equal(TEXT_BINDING_FAIL, 3);
  const refused = textBindingFinding(90, 38, true)!; // the refused deploy
  assert.equal(refused.level, 'fail');
  assert.match(refused.detail, /= 128 of Cloudflare's 128 \(0 left/);
  assert.equal(textBindingFinding(87, 38, true)!.level, 'fail'); // 125: three left
  assert.equal(textBindingFinding(86, 38, true)!.level, 'warn'); // 124
  const faithnet = textBindingFinding(85, 38, true)!; // 123 — faithnet after 2bdcbf12
  assert.equal(faithnet.level, 'warn');
  assert.match(faithnet.detail, /= 123 of Cloudflare's 128 \(5 left/);
  assert.equal(textBindingFinding(82, 38, true)!.level, 'warn'); // 120: eight left
  assert.equal(textBindingFinding(81, 38, true), null); // 119
  assert.match(textBindingFinding(120, REQUIRED_SECRETS.length, false)!.detail, /a lower bound/);
});

test('no declared estate\'s runtime vars, with the secrets every estate must hold, reach the failing margin', () => {
  for (const d of readDeclarations()) {
    const vars = Object.keys(wranglerVars('apps/agent-runtime/wrangler.toml', d.id)).length;
    assert.notEqual(textBindingFinding(vars, REQUIRED_SECRETS.length, false)?.level, 'fail', `${d.id}: ${vars} vars`);
  }
});
