import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TradeTemplate } from '../gateway/types';
import { useApp } from '../store/useApp';
import { TemplateEditor } from './TemplateEditor';

function template(overrides: Partial<TradeTemplate> = {}): TradeTemplate {
  return {
    id: 't1',
    name: '测试模板',
    riskMode: 'percent',
    riskPercent: 0.5,
    riskAmount: 100,
    rewardR: 2,
    steps: [{ atR: 1, closePercent: 50, moveBreakeven: true }],
    autoApply: false,
    ...overrides,
  };
}

function reset(item: TradeTemplate) {
  window.localStorage.clear();
  useApp.setState({ templates: [item], activeTemplateId: item.id, account: null });
}

describe('TemplateEditor 只移保本', () => {
  beforeEach(() => {
    reset(template());
  });

  it('点「只移保本」新增一档空比例阶段', async () => {
    const user = userEvent.setup();
    render(<TemplateEditor templateId="t1" />);

    await user.click(screen.getByRole('button', { name: '只移保本' }));

    expect(useApp.getState().templates[0].steps).toEqual([
      { atR: 1, closePercent: 50, moveBreakeven: true },
      { atR: 2, closePercent: null, moveBreakeven: true },
    ]);
  });

  it('清空平仓比例后阶段改为只移保本', async () => {
    reset(template({ steps: [{ atR: 1.5, closePercent: 50, moveBreakeven: true }] }));
    const user = userEvent.setup();
    render(<TemplateEditor templateId="t1" />);

    const percent = screen.getByTitle(
      '占开仓手数的百分比；留空 = 不平仓，只把止损移到开仓价',
    );
    await user.clear(percent);
    await user.tab();

    expect(useApp.getState().templates[0].steps).toEqual([
      { atR: 1.5, closePercent: null, moveBreakeven: true },
    ]);
  });
});
