// Run explicitly with the three trusted checkouts. No request interception or
// canned journey responses. The test server refuses non-synthetic addresses.
import { strict as assert } from 'node:assert';
import { chromium, expect } from '@playwright/test';
import { startEmailDemo } from './federated-email-demo.mts';

let clock = 0;
const remote = await startEmailDemo(0, () => clock);
try {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:375,height:810}});
    page.setDefaultTimeout(4500);
    const projections: Promise<string>[] = [];
    const requests: string[] = [];
    page.on('request',r=>requests.push(new URL(r.url()).origin));
    page.on('response',r=>{
      if (r.request().method()==='POST') projections.push(r.text().catch(() => 'read failed'));
    });
    const card = page.getByRole('region',{name:'Federation credentials'});
    const click = (name:string)=>page.getByRole('button',{name,exact:true}).click();
    await page.goto(remote.origin);
    // Idle startup must not consume the person's one-hour test session.
    clock += 4_000_000;
    const mailbox = page.getByLabel('Email to verify');
    await expect(mailbox).toHaveValue('one@example.invalid');
    await expect(mailbox).not.toBeEditable();
    await click('Send one code');
    await expect(page.getByLabel('Eight-digit code')).toBeVisible();
    await click('View code');
    const inbox = page.getByLabel('Test code');
    await expect(inbox).toHaveText(/^[0-9]{8}$/);
    const first = await inbox.innerText();
    await expect(page.getByRole('button',{name:/Send another code/})).toBeDisabled();
    clock += 300_130;
    await click('View code');
    await expect(inbox).toContainText('No active code');
    await click('Refresh');
    await click('Send another code');
    await expect(page.getByRole('button',{name:/Send another code/})).toBeDisabled();
    await click('View code');
    await expect(inbox).toHaveText(/^[0-9]{8}$/);
    const code = await inbox.innerText();
    clock += 11_780;
    await page.getByLabel('Eight-digit code').fill(code);
    await click('Verify, connect and save');
    await expect(card).toContainText('Email connected to this Home');
    await expect(inbox).toHaveCount(0);
    await expect(card).toContainText('Verified now');
    await expect(card).toContainText('did:web:');
    await Promise.all(projections);
    clock += 65_030;
    await page.reload();
    await expect(card).toContainText('Verified now');
    await expect(card).toContainText('did:web:');
    await click('Disconnect');
    await expect(page.getByRole('button',{name:'Connect email',exact:true})).toBeVisible();
    await expect(card).toContainText('Verified now');
    await click('Connect email');
    await expect(card).toContainText('Verified now');
    await expect(card).toContainText('Email connected to this Home');
    await expect(page.getByRole('button',{name:'Send one code',exact:true})).toHaveCount(0);
    clock += 3_600_000;
    await click('Refresh');
    await expect(mailbox).toHaveValue('one@example.invalid');
    await expect(card).not.toContainText('Verified now');
    const responses = await Promise.all(projections);
    assert.deepEqual([...new Set(requests)],[remote.origin]);
    for (const r of responses) {
      assert.notEqual(r,'read failed');
      assert.ok(!r.includes(first) && !r.includes(code) && !r.includes('one@example.invalid'));
      assert.doesNotMatch(r,/mailboxVersion|offerRef|receiptRef|credentialStatus|eyJ[A-Za-z0-9_-]+\./);
    }
    assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0);
    console.log('PASS. One signed email VC verified, retained on reload and independent of the local connection.');
  } finally { await browser.close(); }
} finally { remote.close(); }
