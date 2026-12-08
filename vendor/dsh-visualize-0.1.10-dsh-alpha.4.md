# `@nagi-ovo/dsh-visualize` compatibility repack

`dsh-visualize-0.1.10-dsh-alpha.4.tgz` is a local compatibility repack of
`@nagi-ovo/dsh-visualize@0.1.10` from the immutable upstream commit
`6a713a74795fc3043eaad86acf49ac23211ac238`.

| Field | Value |
| --- | --- |
| Upstream archive | `https://codeload.github.com/Nagi-ovo/dsh-visualize/tar.gz/6a713a74795fc3043eaad86acf49ac23211ac238` |
| Upstream SHA-512 integrity | `sha512-oZyj/MVr78umRu3Dp/kRPjp7OqgcCqQks4IBN7/Op13fPXPEQqf1W6XLyitbWF2AWg8PboRSSQ8FarrqXb3ZQA==` |
| Upstream SHA-256 | `4a830ed2dd31b688c3e4fe117c42e2256b24e7ce79954870885346fd4e34b3fe` |
| Repack SHA-512 integrity | `sha512-6+vLHSzg37+PAvSGRFAq4hBUOk/Up2lBtLjjeJVviRypeK6HwP3EZQabwzePyO2mIJ/NHzJZtzJOZfLRQKKvnA==` |
| Repack SHA-256 | `f3f12c4225eee5d49bd662f47e9675ecd1d61f3ca5b8612a229aed88065b3384` |
| Licence | Upstream BSD-3-Clause `LICENSE`, retained unchanged in the archive |

The repack was created with `npm pack` from that exact archive. All packaged
runtime, client, source, asset, locale, documentation and licence bytes are
unchanged. Only `package.json` peer metadata is amended:

- `@deepseek-ai/cordis` adds the exact supported prerelease
  `4.2.0-alpha.3` to `^4.0.1`.
- `@deepseek-ai/dsh-fs`, `dsh-llm`, `dsh-sandbox-policy`, `dsh-session`,
  `dsh-skill` and `dsh-tools` each add the exact supported prerelease
  `0.2.3-alpha.4` to their existing ranges.

Exact prerelease alternatives are intentional. They pin compatibility to
Cordis `4.2.0-alpha.3` and DSH `0.2.3-alpha.4` while preserving all upstream
ranges.
