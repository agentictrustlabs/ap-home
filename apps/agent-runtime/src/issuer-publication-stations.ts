// What differs between the issuer stations on the private publisher path
// (ap-federation spec 464 §4). The loopback ports are those of the custody-side
// host, where both stations run as separate processes:
//   8791 estate evidence · 8792 email authority · 8793 email publication ·
//   8794 custody transport · 8795 email grant standing · 8796 naming authority ·
//   8797 naming publication · 8798 naming grant standing · 8799 estate publication.
// A station is chosen by the operator's installation, never by a caller.
export interface PublicationStation {
  type:'EmailVerified'|'NameRegistered';
  origin:string;
  jose:string;
  sdJwt:string;
  publicationKeyId:string;
  /** Name of the one object that holds the published set. */
  object:string;
  authorityPort:number;
  publicationPort:number;
}
export const publicationStations={
  email:{type:'EmailVerified',origin:'https://email.agenticprimitives.net',
    jose:'issuer-key:vc-jose:email-verified-v1',sdJwt:'issuer-key:sd-jwt:email-verified-v1',
    publicationKeyId:'issuer-publication:email-verified-v1',object:'email-verified-v1',
    authorityPort:8792,publicationPort:8793},
  names:{type:'NameRegistered',origin:'https://names.agenticprimitives.net',
    jose:'issuer-key:vc-jose:name-registered-v1',sdJwt:'issuer-key:sd-jwt:name-registered-v1',
    publicationKeyId:'issuer-publication:name-registered-v1',object:'name-registered-v1',
    authorityPort:8796,publicationPort:8797},
} as const satisfies Record<string,PublicationStation>;
export type StationName=keyof typeof publicationStations;
/** The estate station's authority (Ring 0 spec 465 §6.2.3, apps/agent-runtime/src/evidence/estate-server.ts): the
 * loopback port reserved above for estate evidence. It publishes nothing, so it is not a publication station. */
export const estateAuthorityPort=8791;
/** The estate station's publication half (apps/agent-runtime/src/evidence/estate-publication-server.ts): it signs the
 * estate's three status lists and its revision at the isolated key-service listener. Its one caller is the estate's
 * vault Worker, on its clock. It builds no list, so it is not one of the publication stations above. */
export const estatePublicationPort=8799;

/** THE DIRECT ARRANGEMENT (evidence/estate-signer.ts): the estate's signer Worker answers both of the estate
 * station's routes at this internal origin, over a private service binding, and asks the shared key service itself.
 * An estate is on the station's two processes or on this Worker, by its own setting: a request addressed to one is
 * never answered by the other. */
/** The release signer: ONE process on the operator's host for every estate on a key service (spec 465 §6.2.3,
 *  the direct arrangement). Loopback, plain HTTP; each estate's signer Worker reaches it through one shared private
 *  network service. */
export const releaseSignerPort=8800;
export const ESTATE_SIGNER_ORIGIN='https://estate-signer.internal';
/** The signer Worker's own routes. The station's processes know none of them, and the signer none of the station's:
 * a binding left pointing at the other arrangement gets a refusal, never a signature. */
export const ESTATE_SIGNER_PATHS={issue:'/v1/estate-signer/issue',publish:'/v1/estate-signer/publish',accreditorList:'/v1/estate-signer/accreditor-list'} as const;

/** An unknown or absent station is an installation error. There is no default. */
export function publicationStation(name:unknown):PublicationStation {
  if(name!=='email'&&name!=='names')throw Error('publication_station_invalid');
  return publicationStations[name];
}
