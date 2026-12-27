import { createPublicClient, http, decodeEventLog, parseAbi, decodeErrorResult } from 'viem';
const c = createPublicClient({ transport: http('https://fr-estate-8-runtime.richardpedersen3.workers.dev/rpc') });
const r = await c.getTransactionReceipt({ hash: process.argv[2] as `0x${string}` });
const abi = parseAbi(['event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)', 'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)']);
for (const l of r.logs) { try { const e = decodeEventLog({ abi, data: l.data, topics: l.topics }); console.log(e.eventName, JSON.stringify(e.args, (_, v) => typeof v === 'bigint' ? v.toString() : v)); } catch {} }
