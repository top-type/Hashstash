# Hashstash v0.4.0 genesis commitment

The anchor is **Bitcoin mainnet block 981,979**. The reference tip at announcement was 981,977 (`00000000000000000001753ea42043ad84626078d4df559ac6c8c6c64dec4b37`). The chain starts empty. No balances, proposals, buyback pool, orders or blocks are imported from v0.3.4. There is no premine or scheduled stash distribution.

The consensus rules are in this commit. Use [getLaunchParams](src/params.js) with its initial values and only the genesis inputs below replaced. The release uses public network endpoints and a separate data directory. The staged and CPU identities are test networks. See [the curve rules](CURVE.md) for trading, issuance, governance, storage and settlement.

1. Get Bitcoin block 981,979 and its immediate successor from a synced Bitcoin mainnet node. Verify both heights and their membership in the best chain. Use the anchor header timestamp in seconds as `genesisTime`. Let H be the anchor block hash in display order with all 64 lowercase hex digits.
2. Use the following UTF-8 message with H substituted for the braces, with no trailing newline.

   ```text
   Hashstash v0.4.0 / curve / Bitcoin block 981979 / {H}
   ```

3. The [genesis header](src/block.js) has version 1, a zero parent, the raw double SHA-256 of this message as Merkle root, the specified time, bits `0x1a021344` and nonce 0. Its hash in display order is the chain ID. After one Bitcoin successor the release pins this identity permanently, even if Bitcoin subsequently reorganizes.

```sh
anchor=$(bitcoin-cli getblockhash 981979)
successor=$(bitcoin-cli getblockhash 981980)
node scripts/derive-curve-genesis.mjs 981979 "$(bitcoin-cli getblockheader "$anchor" false)" "$(bitcoin-cli getblockheader "$successor" false)"
```

The script checks proof of work and linkage. Verify the heights independently. The public software requires no runtime Bitcoin service.

## Launch record

[The public commitment](https://github.com/top-type/Hashstash/blob/df28613f346383a8e8d79eb0bd22bd3d8cdad13c/GENESIS.md) fixes the rules and height. The observed Bitcoin tip after publication was 981,977.

- Bitcoin block [981,979](https://mempool.space/block/00000000000000000000c6bfad3cc38d0f0d4b3a0fcfc4325a949861b2dc6084) at 2026-12-28 09:12:00 UTC
- Successor [981,980](https://blockstream.info/block/000000000000000000000ed5f9552ca3df944e2f0d55222d51820164d60195e6)
- Public Hashstash chain ID `83f9cab9f07aa6831a648b19fd80c0f3ec2e25296dc01d70f6728260eb2444f8`

The two Bitcoin headers are available in the [reproduction test](test/public-anchor.test.js).
