// Every account question this Home asks goes through here, so a returning person's account is found under the factory that
// made it (@ap-home/shared/estate-accounts says why).
import { EstateAccountClient } from '@ap-home/shared/estate-accounts';
import { PREVIOUS_GENERATION } from './chain';

type Options = ConstructorParameters<typeof EstateAccountClient>[0];

export class HomeAccountClient extends EstateAccountClient {
  constructor(options: Omit<Options, 'previousFactories'>) {
    super({ ...options, previousFactories: PREVIOUS_GENERATION ? [PREVIOUS_GENERATION.factory] : [] });
  }
}
