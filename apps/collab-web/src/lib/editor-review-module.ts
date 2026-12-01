import type { EditorModule } from "@docx-editor.dev/core/contracts/modules"
import { collectReviewItems, revisionItemsOf } from "@docx-editor.dev/core/store"

export const editorModules: readonly EditorModule[] = [
  {
    id: "collab-review",
    review: {
      displayModes: ["all-markup", "proposed"],
      pane: { opening: "manual" },
      collectReviewItems,
      revisionItemsOfParagraph: (part, paragraphId) =>
        revisionItemsOf(part).filter(
          (item) =>
            item.ranges.length > 0 &&
            item.ranges.every(
              ({ start, end }) =>
                start.paragraphId === paragraphId && end.paragraphId === paragraphId,
            ),
        ),
    },
  },
]
