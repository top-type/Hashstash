# Hashstash v0.2.6 genesis commitment

The launch anchor is **Bitcoin mainnet block 981,360**. The reference tip when selecting this height was 981,357 (`0000000000000000000070de486be111f5ab97a269536f360db4e3adb50de69b`).

Use the consensus rules of [v0.2.5](https://github.com/top-type/Hashstash/tree/f93dc0223faba519112e4ddfc8226b6dcb3a5321) unchanged except for the two genesis inputs below. The old network has no balances or history on this chain. There is no allocation at genesis.

1. Get the 80-byte Bitcoin header at height 981,360 from a synced Bitcoin mainnet node. Let H be its block hash in normal display order, 64 lowercase hex digits including leading zeros. Let T be its header timestamp in seconds.
2. Set `genesisTime` to T. Set `genesisMessage` to the following exact UTF-8 text, replacing `{H}` with H. No trailing newline.

   ```text
   hashstash: hashes to spend, stash to hold. Not before Bitcoin block 981360, {H}. Governed capacity v6
   ```

3. Use the existing `genesis()` in [src/block.js](src/block.js). The header has version 1, a zero parent, the raw double SHA-256 of the message as the Merkle root, time T, bits `0x1a021344` and nonce 0. The chain ID is the header hash in display order.

Anyone can derive the same chain before downloading the release. Run the following in this checkout with a synced Bitcoin Core node.

```sh
hash=$(bitcoin-cli getblockhash 981360)
node scripts/derive-genesis.mjs "$(bitcoin-cli getblockheader "$hash" false)"
```

The script computes the result for the supplied header. Verify its height on Bitcoin independently. The release will pin the header after a successor confirms it on Bitcoin mainnet. The resulting Hashstash chain stays fixed even if Bitcoin later reorganizes. There is no runtime Bitcoin service, fallback genesis or operator-selected nonce.
