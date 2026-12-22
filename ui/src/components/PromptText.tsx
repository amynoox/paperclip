import { MarkdownBody, type MarkdownExternalReferenceMap } from "./MarkdownBody";

/** Decision prompts use the same safe Markdown and reference media as task chat. */
export function PromptText({ children, className = "paperclip-markdown-on-accent", externalReferences }: {
  children: string;
  className?: string;
  externalReferences?: MarkdownExternalReferenceMap;
}) {
  return <MarkdownBody className={className} externalReferences={externalReferences} mediaMode="reference">{children}</MarkdownBody>;
}
