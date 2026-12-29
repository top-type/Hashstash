# Hashstash v0.5.0 genesis commitment

The anchor is **Bitcoin mainnet block 982,223**. The reference tip at announcement was 982,222 (`00000000000000000001118ef9a6c9a6c2b6cda9a7125e07ea601d37e42b5c83`). The new network starts with zero balances, zero stash, an empty reserve and an empty buyback pool. There is no premine or scheduled stash distribution.

The [consensus rules](https://github.com/top-type/Hashstash/tree/d3721acdb5e16fa836042026102039cad9479707) and initial values are those of v0.4.25. Use [getLaunchParams](src/params.js) with only the genesis inputs below replaced. The public network uses separate data directories and public peers. See [the curve rules](CURVE.md) for trading, governance and fees.

1. Verify the heights and best-chain membership of Bitcoin block 982,223 and its immediate successor on mainnet. Use the anchor header timestamp in seconds as `genesisTime`. Let H be the block hash in display order with all 64 lowercase hex digits.
2. Use the following UTF-8 message with H substituted for the braces, with no trailing newline.

   ```text
   Hashstash v0.5.0 / curve / Bitcoin block 982223 / {H}
   ```

3. The [genesis header](src/block.js) has version 1, a zero parent, the raw double SHA-256 of this message as Merkle root, the specified time, bits `0x1a021344` and nonce 0. Its hash in display order is the chain ID. After one Bitcoin successor the release pins this identity permanently, even if Bitcoin subsequently reorganizes.

```sh
anchor=$(bitcoin-cli getblockhash 982223)
successor=$(bitcoin-cli getblockhash 982224)
node scripts/derive-curve-genesis.mjs 982223 "$(bitcoin-cli getblockheader "$anchor" false)" "$(bitcoin-cli getblockheader "$successor" false)"
```

The script checks proof of work and linkage. Verify the heights independently. The public software requires no runtime Bitcoin service.
