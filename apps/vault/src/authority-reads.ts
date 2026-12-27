// The estate's authority checks, in an object placed beside its chain (`@ap-home/shared/near-authority`, spec 466 L29).
// Memory only: it stores nothing, holds no key and grants nothing. Reachable by binding only.
import { DurableObject } from 'cloudflare:workers';
import type { AuthorityEnv } from '@ap-home/shared/authority-observations';
import { whereAmI } from '@ap-home/shared/near-objects';
import { nearAuthorityOf, type NearAuthority } from '@ap-home/shared/near-authority';

export class AuthorityReads extends DurableObject<AuthorityEnv> {
  where() { return whereAmI(); }
  read(...a: Parameters<NearAuthority['read']>) { return nearAuthorityOf(this.env).read(...a); }
  revoked(...a: Parameters<NearAuthority['revoked']>) { return nearAuthorityOf(this.env).revoked(...a); }
  accepted(...a: Parameters<NearAuthority['accepted']>) { return nearAuthorityOf(this.env).accepted(...a); }
}
