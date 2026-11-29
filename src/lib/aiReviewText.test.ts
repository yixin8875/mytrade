import { describe, expect, it } from 'vitest';
import { parseAiReview } from './aiReviewText';

describe('parseAiReview', () => {
  it('按 ### 标题分段并去掉列表符号', () => {
    const text =
      '### 做对了什么\n- 控制仓位。\n- 没有追单。\n\n### 问题出在哪\n- 第二笔偏早。\n';

    expect(parseAiReview(text)).toEqual([
      { title: '做对了什么', lines: ['控制仓位。', '没有追单。'] },
      { title: '问题出在哪', lines: ['第二笔偏早。'] },
    ]);
  });

  it('没有标题时保留为无标题段落', () => {
    expect(parseAiReview('第一段。\n第二段。')).toEqual([
      { title: '', lines: ['第一段。', '第二段。'] },
    ]);
  });

  it('忽略空行与多余空白', () => {
    expect(parseAiReview('\n  ### 下次怎么做  \n  -  浮盈到 1R 移到保本  \n')).toEqual([
      { title: '下次怎么做', lines: ['浮盈到 1R 移到保本'] },
    ]);
  });
});
