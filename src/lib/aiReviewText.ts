/** AI 复盘正文的轻量解析：模型按约定输出三节 Markdown，这里拆成可渲染的分段。 */

export interface AiReviewSection {
  /** 标题（没有标题时为空串，正文保留为无标题段落） */
  title: string;
  lines: string[];
}

const HEADING = /^#{2,4}\s+(.+?)\s*$/;
const BULLET = /^[-*•]\s+/;

export function parseAiReview(text: string): AiReviewSection[] {
  const sections: AiReviewSection[] = [];
  let current: AiReviewSection | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.match(HEADING);
    if (heading) {
      current = { title: heading[1], lines: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { title: '', lines: [] };
      sections.push(current);
    }
    current.lines.push(line.replace(BULLET, ''));
  }
  return sections;
}
