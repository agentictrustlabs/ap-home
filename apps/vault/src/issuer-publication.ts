// Private issuer-vault composition. No HTTP or MCP method accepts these bindings.
import { ledgerEntitlementResolver } from './entitlements.js';
import { createPublicationJournal, createStatusFinalityReader, type ProfileReader,
  type JournalOptions, type StatusProfile } from './issuer-publication-journal.js';
import { createVaultStatusSource, type VaultStatusSourceOptions } from './issuer-status-projection.js';
import { createPublicationObserver, type PublicationObserverOptions } from './issuer-publication-observer.js';
import { createIssuerStatusReceiptStore } from './issuer-status-receipt.js';
import type { DemoVault, SealedVaultRecord } from './vault.js';

type Act=Parameters<JournalOptions['authorize']>[0];
type Published=Parameters<ReturnType<typeof createVaultStatusSource>['restore']>[0];
type Op='read'|'write';
type Vault=Pick<DemoVault,'readStored'|'page'|'writeGuarded'>;
export interface PublicationInstallation {
  profile:StatusProfile;
  chain:ProfileReader;
  observerId:string;
  expectedLists:readonly string[];
  publisher:string;
  publicationKeyId:string;
  now():number;
  /** Bound to the pinned delegation and the current AP chain observations. */
  grant(request:{issuer:string;publisher:string;resource:string;action:Op|'release'}):Promise<boolean>;
  /** Separate authorization of the specific issuer act. Journal access alone is insufficient. */
  approveAct(request:Act):Promise<boolean>;
  observer:Pick<PublicationObserverOptions,'chain'|'readObservation'>;
  restoreSlots:VaultStatusSourceOptions['restoreSlots'];
}

export interface PublicationVaultHost {
  audience:string;
  ledger:ReturnType<typeof ledgerEntitlementResolver>;
  /** Authorize this host's current key binding for this exact operation. */
  open(owner:string,resource:string,action:Op):Promise<Vault>;
}

export function bindIssuerPublication(options:PublicationInstallation, host:PublicationVaultHost) {
  const profile=Object.freeze({...options.profile});
  const {observerId,expectedLists,now,restoreSlots,publicationKeyId,grant,approveAct}=options;
  const owner=profile.issuer.toLowerCase(),actor=options.publisher.toLowerCase();
  const issuer='eip155:'+profile.chainId+':'+owner;
  if (!host.audience?.trim() || !/^0x[0-9a-f]{40}$/.test(actor) || actor===owner || /^0x0{40}$/.test(actor) ||
      !/^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(publicationKeyId)) throw Error('invalid_publisher');
  async function allowed(resource:string,action:Op|'release') {
    if (!Number.isSafeInteger(now()) || await grant({issuer,publisher:actor,resource,action})!==true) return false;
    const decision=await host.ledger.resolve({actor,principal:owner,audience:host.audience,resource,
      action:action==='release'?'write':action,classification:'internal',purpose:'credential-status-publication',at:new Date(now())});
    return decision.decision==='allow' && decision.reason==='matched' && !decision.allowedFields &&
      !Object.values(decision.constraints??{}).some(Boolean) && decision.matchedCredentials.length>0 && !decision.matchedCredentials.includes('owner-self');
  }
  async function open(account:string,resource:string,action:Op) {
    if (account!==owner || !await allowed(resource,action)) throw Error('publication_entitlement_denied');
    return host.open(owner,resource,action);
  }
  // Re-authorize at the point of use. Never retain a decrypted vault handle across requests.
  const vault:Vault={
    async readStored(a,r){return (await open(a,r,'read')).readStored(a,r);},
    // The enumeration grant fetches the rows sealed; each record is opened only under its own grant, asked at that moment.
    async page(a,r,opts){
      const gated=(row:SealedVaultRecord):SealedVaultRecord=>({resource:row.resource,open:async()=>{await open(a,row.resource,'read');return row.open();}});
      const {rows,next}=await (await open(a,r,'read')).page(a,r,opts);
      return {next,rows:rows.map(row=>({...gated(row),companion:row.companion && gated(row.companion)}))};
    },
    async writeGuarded(a,r,data,cond){return (await open(a,r,'write')).writeGuarded(a,r,data,cond);},
  };
  const journal:ReturnType<typeof createPublicationJournal>=createPublicationJournal({vault,profile,observerId,now,
    verifyObserver:binding=>verifyObserver(binding),
    readFinal:createStatusFinalityReader(profile,options.chain,now),
    authorize:async request=>request.issuer===issuer && (request.action==='read' ||
      await approveAct(Object.freeze({...request}))===true)});
  const verifyObserver=createPublicationObserver({issuer,observerId,now,chain:options.observer.chain,
    readObservation:options.observer.readObservation,readFinalizedHead:journal.readFinalizedHead});
  const receipts=createIssuerStatusReceiptStore({vault,owner,chainId:profile.chainId,observerId,now,verifyObserver,
    authorize:async r=>r.issuer===issuer && r.observerId===observerId && allowed(r.resource,r.phase)});
  const source=createVaultStatusSource({vault,owner,chainId:profile.chainId,expectedLists,now,restoreSlots,
    readFinalizedHead:journal.readFinalizedHead,authorizeRead:async r=>r.issuer===issuer && allowed(r.resource,'read')});
  const authorizeRelease=async (requested:Published) => {
    const active=await journal.readFinalizedHead(issuer);
    if (!active || requested.issuer!==issuer || active.head.sequence!==requested.sequence ||
        active.head.count!==requested.count || active.head.inventoryDigest!==requested.inventoryDigest) return false;
    return await allowed('vault:credential.publication:release:'+publicationKeyId,'release') &&
      now()<Math.min(active.freshUntilMs,requested.freshUntilMs);
  };
  return {journal,receipts,source,authorizeRelease};
}
