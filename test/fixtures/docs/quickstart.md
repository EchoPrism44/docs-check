# Quickstart

Read the latest block.

```ts
import { createPublicClient, http } from 'viem';
import { sepolia } from 'viem/chains';

const client = createPublicClient({ chain: sepolia, transport: http() });
console.log(await client.getBlockNumber());
```

Read a token balance. This one was written for an old viem version.

```ts
import { createPublicClient, getContract, http, parseAbi } from 'viem';
import { sepolia } from 'viem/chains';

const publicClient = createPublicClient({ chain: sepolia, transport: http() });
const token = getContract({
  address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
  abi: parseAbi(['function balanceOf(address) view returns (uint256)']),
  publicClient,
});
```

A fragment that relies on the block above:

```ts
const balance = await token.read.balanceOf(['0x0000000000000000000000000000000000000000']);
```

Skipped with the fence option:

```ts skip-check
import { notReal } from 'viem';
```
