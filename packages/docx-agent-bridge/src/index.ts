export const DOCX_AGENT_BRIDGE_PACKAGE_NAME = "@workspace/docx-agent-bridge"

export { adaptEditor, openDocx, type DocxBytes, type DocxTarget } from "./host"
export { ensureEditableDocx } from "./editable-docx"
export { applyDocOps, type ApplyDocOpsOptions, type ApplyDocOpsResult } from "./apply"
export { inspectDocument, type CanonicalDocument, type InspectDocumentOptions } from "./inspect"
