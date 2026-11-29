# `@nagi-ovo/dsh-visualize` compatibility repack

`dsh-visualize-0.1.10-dsh-alpha.3.tgz` is a local compatibility repack of
`@nagi-ovo/dsh-visualize@0.1.10` from the immutable upstream commit
`6a713a74795fc3043eaad86acf49ac23211ac238`.

| Field | Value |
| --- | --- |
| Upstream archive | `https://codeload.github.com/Nagi-ovo/dsh-visualize/tar.gz/6a713a74795fc3043eaad86acf49ac23211ac238` |
| Upstream SHA-512 integrity | `sha512-oZyj/MVr78umRu3Dp/kRPjp7OqgcCqQks4IBN7/Op13fPXPEQqf1W6XLyitbWF2AWg8PboRSSQ8FarrqXb3ZQA==` |
| Upstream SHA-256 | `4a830ed2dd31b688c3e4fe117c42e2256b24e7ce79954870885346fd4e34b3fe` |
| Repack SHA-512 integrity | `sha512-WpiTyob117zy/fObPcUpVuJ8Y/441cdfis0GWoUmrZRvBhEPc7xoHys/ArVPOIuhCNvnU+2OyWgUM6MXvrOWFQ==` |
| Repack SHA-256 | `c329c7c4b522bf31e9e69d03e0c836e1823ee76e7a9f901f01ec5b6bf25c418f` |
| Licence | Upstream BSD-3-Clause `LICENSE`, retained unchanged in the archive |

The repack was created with `npm pack` from that exact archive. All packaged
runtime, client, source, asset, locale, documentation and licence bytes are
unchanged. Only `package.json` peer metadata is amended:

- `@deepseek-ai/cordis` adds the exact supported prerelease
  `4.2.0-alpha.2` to `^4.0.1`.
- `@deepseek-ai/dsh-fs`, `dsh-llm`, `dsh-sandbox-policy`, `dsh-session`,
  `dsh-skill` and `dsh-tools` each add the exact supported prerelease
  `0.2.3-alpha.3` to their existing ranges.

Exact prerelease alternatives are intentional. They pin compatibility to
Cordis `4.2.0-alpha.2` and DSH `0.2.3-alpha.3` while preserving all upstream
ranges.
