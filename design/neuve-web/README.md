# Review interface

The [review interactions](review-interactions.md) describe how a person moves from a batch to a decision. The [marker guide](context-markers.md) covers citations, comments and evidence in the margin. The [feature map](../../architecture/feature-map/README.md#neuve) and [desk flows](../../architecture/state-flows/neuve/review-desk.md) describe what the running app supports and which questions remain open.

The live [Figma design system](https://www.figma.com/design/Ye2zTyk0LbcwufrAKv3HAS/Design-System) holds approved designs. The [design guide](design-system.md) maps components to the app and Storybook. The Claude Design canvas is the source for prototypes. Its [repository export](design-export/) contains `.dc.html` artboards and [canvas.json](design-export/canvas.json) for the layout and motion storyboard. Rendering those boards requires the canvas runtime.

The boards govern prototype layout and behaviour when the text differs. The [Main artboard](design-export/Main.dc.html) takes precedence for the integrated review desk. The [app’s CSS](../../apps/neuve-web/packages/ui/src/styles/globals.css) determines colour values. The boards’ `--hunk` maps to `--nv-expand` in the [shared palette](../../apps/neuve-web/packages/ui/src/styles/colour.css). Storybook demonstrates the implemented behaviour.

Design changes need owner approval before they reach Figma. The [parity rules](design-system.md#keeping-every-surface-in-step) cover changes in either direction, including fixes in the running app. Screenshots, recordings and test results belong in proof records.
