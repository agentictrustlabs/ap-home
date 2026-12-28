// Keep the provider settings with the Home that offers this login. Connect Auth
// enforces PKCE, one-use attempts, issuer, audience and signature checks.
import {
  beginLogin as begin, completeAttemptBoundLogin,
  type BeginLoginInput, type CompleteAttemptBoundLoginInput,
} from '@agenticprimitives/connect-auth/google';
export { oidcFacetId, type OidcLoginAttemptStore, type OidcLoginAttemptV1 } from '@agenticprimitives/connect-auth/google';
const config = {
  issuers: ['https://api.youversion.com/auth/token', 'https://api.youversion.com'],
  authorizationEndpoint: 'https://api.youversion.com/auth/authorize',
  tokenEndpoint: 'https://api.youversion.com/auth/token',
  jwksUri: 'https://api.youversion.com/.well-known/jwks.json',
};
export const beginLogin = (input: Omit<BeginLoginInput, 'config'>) => begin({ ...input, config });
// The social identity is (issuer, subject). This login cannot prove mailbox control.
export const completeLogin = (input: Omit<CompleteAttemptBoundLoginInput, 'config' | 'clientSecret' | 'requireEmailVerified'>) =>
  completeAttemptBoundLogin({ ...input, config, requireEmailVerified: false });
