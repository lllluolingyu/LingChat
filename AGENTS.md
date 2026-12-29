# Working on LingChat

## GitHub releases

Mark every release before `v1.0.0` as a pre-release, including when publishing
a draft. Pass `--prerelease` to `gh release create` or `gh release edit`.
Verify that `gh release view <tag> --json isPrerelease --jq .isPrerelease`
returns `true`.
