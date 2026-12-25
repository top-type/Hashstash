# Hashstash v0.3.0 genesis commitment

The launch anchor is **Bitcoin mainnet block 981,486**. The reference tip when selecting this height was 981,485 (`00000000000000000001a80d94601223171ce5bc99f08026cd3fe73bee252784`).

Use the consensus rules in this commitment, including [buyback carry-forward](src/consensus.js), with the two genesis inputs below. Every unspent buyback hash remains in the buyback, including the full balance when neither market fills. The new chain starts with zero balances, zero scheduled stash and an empty buyback. It imports no transactions or proposals.

1. Get the 80-byte Bitcoin header at height 981,486 from a synced Bitcoin mainnet node. Let H be its block hash in normal display order, 64 lowercase hex digits including leading zeros. Let T be its header timestamp in seconds.
2. Set `genesisTime` to T. Set `genesisMessage` to the following exact UTF-8 text, replacing `{H}` with H. No trailing newline.

   ```text
   hashstash: hashes to spend, stash to hold. Not before Bitcoin block 981486, {H}. Buyback carry-forward v7
   ```

3. Use the existing `genesis()` in [src/block.js](src/block.js). The header has version 1, a zero parent, the raw double SHA-256 of the message as the Merkle root, time T, bits `0x1a021344` and nonce 0. The chain ID is the header hash in display order.

Anyone can derive the same chain before downloading the release. Run the following in this checkout with a synced Bitcoin Core node.

```sh
hash=$(bitcoin-cli getblockhash 981486)
node scripts/derive-genesis.mjs "$(bitcoin-cli getblockheader "$hash" false)"
```

The script computes the result for the supplied header. Verify its height on Bitcoin independently. The release pins the header after one successor on Bitcoin mainnet. The resulting Hashstash chain stays fixed even if Bitcoin later reorganizes. There is no runtime Bitcoin service, fallback genesis or operator-selected nonce.

## Launch record

The [published commitment](https://github.com/top-type/Hashstash/blob/df55b52948e2517aca3a32b589325a4e15fce09c/GENESIS.md) fixes the rules and anchor height.

- Bitcoin block [981,486](https://mempool.space/block/0000000000000000000031107e00bf53a88a58dca1cd3ed73ca01655b30b0920) at 2026-12-24 23:52:06 UTC
- Successor [981,487](https://mempool.space/block/000000000000000000005544a450f45af41343560c39402f89e2b8a4d06c2baf)
- Hashstash chain ID `f81fe7ad16d30b38221a8e4023036718444309cd7116f24ebd026cadc38fbeaf`
