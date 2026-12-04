import { fileURLToPath } from 'node:url';
import { releasedAdapterCensus, censusGate } from './lib/faithnet-adapter-census.mts';
const result = releasedAdapterCensus(fileURLToPath(new URL('../', import.meta.url)));
console.log(JSON.stringify(result));
console.log('✓ ' + censusGate + ' · all approved definitions inspected, ' + result.capabilities.length + ' distinct capabilities lack declarations');
