// Operator-only AKCS transport. Keep canonical authorization and body headers
// intact. The operator provisions the private TLS certificate separately.
export function privateEmailCustody(send=fetch):typeof fetch {
  return async (url,init)=>{
    const match=typeof url==='string'&&/^https:\/\/email-kms\.agenticprimitives\.net(\/v1\/keys\/[a-f0-9-]{36}\/(public-key|sign))$/.exec(url);
    if(!match || init?.redirect!=='manual' || init.method!==(match[2]==='public-key'?'GET':'POST'))
      throw Error('private_custody_refused');
    const headers=new Headers(init.headers);
    if(headers.has('host') || !headers.has('x-akcs-tenant-id') || !headers.has('authorization'))
      throw Error('private_custody_refused');
    const response=await send('https://10.60.1.5:9443'+match[1],init);
    if(response.redirected || (response.status>=300 && response.status<400))
      throw Error('private_custody_refused');
    return response;
  };
}
