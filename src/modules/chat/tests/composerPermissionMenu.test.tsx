import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import '@/modules/i18n';

test('the menu identifies the active mode and sends the selected permission mode', () => {
  const selectMode = vi.fn();
  render(
    <ComposerPermissionMenu
      permissionMode="plan"
      permissionModes={['plan', 'default']}
      onSelectPermissionMode={selectMode}
      providerLabel="Claude"
    />,
  );

  fireEvent.click(screen.getByRole('button', { name: /^Plan Mode/ }));
  expect(screen.getByRole('menuitemradio', { checked: true }).textContent).toContain('Plan Mode');
  fireEvent.click(screen.getByRole('menuitemradio', { name: /^Default Mode/ }));

  expect(selectMode.mock.calls).toEqual([['default']]);
  expect(screen.queryByRole('menu')).toBeNull();
});
