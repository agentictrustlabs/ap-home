import {expect, it, vi, afterEach} from 'vitest';
import {workspaceOwner} from './workspace-owner';
afterEach(() => vi.unstubAllGlobals());
it('requires the same popup opener, registered HTTPS origin and request state', async () => {
  const opener = {postMessage:vi.fn()};
  const origin = 'https://desk.example';
  const events = new EventTarget();
  vi.stubGlobal('window',Object.assign(events,{opener,setTimeout,clearTimeout}));
  for (const redirect of ['http://127.0.0.1:8794/',origin+'/other','https://unregistered.example/']) {
    expect(() => workspaceOwner('s',redirect,[origin+'/','http://127.0.0.1:8794/'])).toThrow();
  }
  const result = workspaceOwner('s',origin+'/',[origin+'/']);
  expect(opener.postMessage).toHaveBeenCalledWith({type:'AP_WORKSPACE_READY',state:'s'},origin);
  const send = (source:unknown, from:string, state:string, proof:string) =>
    events.dispatchEvent(Object.assign(new Event('message'),{source,origin:from,data:{type:'AP_WORKSPACE_OWNER',state,proof}}));
  send({},origin,'s','wrong source');
  send(opener,origin+'.invalid','s','wrong origin');
  send(opener,origin,'other','wrong state');
  send(opener,origin,'s','correct');
  expect(await result).toBe('correct');
});
