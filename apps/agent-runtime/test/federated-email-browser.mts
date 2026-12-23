// Run explicitly with the three trusted checkouts. No request interception or
// canned journey responses. The test server refuses non-synthetic addresses.
import { strict as assert } from 'node:assert';
import { chromium, expect } from '@playwright/test';
import { startEmailDemo } from './federated-email-demo.mts';

const remote = await startEmailDemo();
try {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:375,height:810}});
    page.setDefaultTimeout(4500);
    const projections: Promise<string>[] = [];
    const requests: string[] = [];
    page.on('request',r=>requests.push(new URL(r.url()).origin));
    page.on('response',r=>{
      if (r.request().method()==='POST') projections.push(r.text());
    });
    const card = page.getByRole('region',{name:'Federation credentials'});
    const click = (name:string)=>page.getByRole('button',{name,exact:true}).click();
    await page.goto(remote.origin);
    await click('Use a saved email');
    await click('Send one code');
    await expect(page.getByLabel('Eight-digit code')).toBeVisible();
    await click('View code');
    const inbox = page.getByLabel('Test code');
    await expect(inbox).toHaveText(/^[0-9]{8}$/);
    const code = await inbox.innerText();
    await page.getByLabel('Eight-digit code').fill(code);
    await click('Verify email');
    await expect(card).toContainText('Ready to review');
    await click('Connect email');
    await expect(card).toContainText('Email connected to this Home');
    await expect(card).not.toContainText('Verified now');
    await click('Verify and save in my vault');
    await expect(card).toContainText('Verified now');
    await expect(card).toContainText('did:web:');
    await Promise.all(projections);
    await page.reload();
    await expect(card).toContainText('Verified now');
    await expect(card).toContainText('did:web:');
    await click('Disconnect');
    await expect(page.getByRole('button',{name:'Connect email',exact:true})).toBeVisible();
    await expect(card).toContainText('Verified now');
    const responses = await Promise.all(projections);
    assert.deepEqual([...new Set(requests)],[remote.origin]);
    for (const r of responses) {
      assert.ok(!r.includes(code) && !r.includes('one@example.invalid'));
      assert.doesNotMatch(r,/mailboxVersion|offerRef|receiptRef|credentialStatus|eyJ[A-Za-z0-9_-]+\./);
    }
    assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0);
    console.log('PASS. One signed email VC verified, retained on reload and independent of the local connection.');
  } finally { await browser.close(); }
} finally { remote.close(); }
