# Third-party notices

The project [MIT License](LICENSE) covers original software the contributors have authority
to license. Preserve existing file notices. Dependencies, data, artwork, fonts, specifications,
service access and third-party marks have their own terms. The list below highlights components
requiring particular care. Inspect the exact output and retain the relevant license texts, source
and modification notices with each distribution.

## Home

- [Browser notices](apps/home/public/third-party-notices.txt) include inline artwork and dependency
  attribution. Distribute these with the client. Retain the Lucide ISC and Feather MIT notices
  for adapted paths, the Apache 2.0 license for both RealtimeKit packages and the EPL 2.0 text
  and matching source directions for elkjs and ELK. Recheck source availability with each build.
- [Native image notices](apps/home/public/native-image-notices.txt) identify the Linux libraries
  traced by the server build. Keep standalone servers, native binaries and container images out
  of this source release. Packaging them separately requires review of each platform's libraries,
  corresponding source, patches, build instructions, replacement rights and required notices.
- [Holder prover](apps/holder-prover/THIRD_PARTY_NOTICES.md) includes the OpenAC attribution
  correction. The parameter files are separate inputs to the build.
- The default [runtime image](apps/agent-runtime/runtime-container/README.md) uses a local stub.
  The optional Claude Code integration needs an independently supplied operator image. No
  vendor software or installation recipe is included. Review the adapter, authentication, model
  access and hosted use under the applicable terms before enabling it.
- Source comments credit earlier `global-church/gcid` and impact application work. Preserve those
  credits and verify permissions for the ports, site assets, examples and model-derived materials.

## Delivered license appendix

The [license appendix](apps/home/public/dependency-licenses.txt) includes the project license and
additional installed dependency notices. Serve it with the site. When the lock changes, install
the frozen dependencies and use the core repository's `scripts/release-inventory.mjs` from
this directory with a private output directory and `--write-notices`. Review the generated texts
and the outstanding items in `review.tsv` against the files actually included in the build.

## Supplemental notices

Section 4 of the [curated notices](apps/home/public/third-party-notices.txt) supplies
the MIT notice for [Cloudflare Containers 0.3.7](https://github.com/cloudflare/containers/blob/298169f4aaba82e7b712458b7c6b14fc3e40ad78/LICENSE-MIT),
the notices in the published README files for fastdom 1.0.12 and strictdom 1.0.1,
and [Next.js 15.5.29 terms](https://github.com/vercel/next.js/blob/v15.5.29/license.md)
for the environment loader and Linux x64 compiler packages.
[client-only 0.0.1](https://registry.npmjs.org/client-only/0.0.1) declares MIT.
The package omits a copyright line. Retain the standard permission and disclaimer.
Keep this supplement with the generated appendix when refreshing dependencies.
