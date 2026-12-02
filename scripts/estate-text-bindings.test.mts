import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REQUIRED_SECRETS, TEXT_BINDING_HEADROOM, TEXT_BINDING_LIMIT, readDeclarations, textBindingFinding, wranglerVars } from './estate-shape.mts';

test('an env within 5 of Cloudflare\'s 128 text bindings fails the shape (the 2026-12-02 faithnet refusal, code 10055)', () => {
  assert.equal(TEXT_BINDING_LIMIT, 128);
  assert.match(textBindingFinding(90, 38, true)!.detail, /= 128 of Cloudflare's 128/); // the refused deploy
  assert.ok(textBindingFinding(85, 38, true)); // 123: five left — within the headroom
  assert.equal(textBindingFinding(84, 38, true), null); // 122
  assert.match(textBindingFinding(120, REQUIRED_SECRETS.length, false)!.detail, /a lower bound/);
  assert.equal(TEXT_BINDING_HEADROOM, 5);
});

test('every declared estate\'s runtime vars, with the secrets every estate must hold, leave the headroom', () => {
  for (const d of readDeclarations()) {
    const vars = Object.keys(wranglerVars('apps/agent-runtime/wrangler.toml', d.id)).length;
    assert.equal(textBindingFinding(vars, REQUIRED_SECRETS.length, false), null, `${d.id}: ${vars} vars`);
  }
});
