# Sources for the dev loop

## Testing action order

The `bombadil-property-testing` marker in [What counts as proof](SKILL.md#what-counts-as-proof) refers to [Oskar Wickström's demonstration on AI That Works](https://www.youtube.com/watch?v=u5QP7pgu1QY&t=2087s), published December 11, 2026 and reviewed December 20, 2026. It shows how to generate actions that make sense in the current state and check a rule as the state changes. [The discussion of shrinking](https://www.youtube.com/watch?v=u5QP7pgu1QY&t=1630s) explains how to remove steps while preserving the failure.

The skill uses the method in its own words. [Bombadil 0.9.0](https://github.com/antithesishq/bombadil/releases/tag/v0.9.0) explored the example app's Places list for five minutes on agentlane 0.7.2. All 421 additions survived a reload. Keep Bombadil optional unless it finds reproducible failures that focused tests miss. Since [trace replay can diverge](https://antithesishq.github.io/bombadil/browser/4.1-reproducing-violations.html), the project's runner still has to reproduce the failure.
