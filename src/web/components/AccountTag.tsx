// A project's version-control account as a tag, by its display name and kind
// (Phase 8 spec section 3, item 5). A project without one shows nothing.
import type { Project } from '../../shared/types';
import { useAccounts } from '../accounts-store';
import { accountNameById } from '../lib/accounts-logic';

export function AccountTag({ project }: { project: Pick<Project, 'vcAccountId'> }) {
  const { accounts } = useAccounts();
  const name = accountNameById(accounts, project.vcAccountId);
  return name ? <span className="tag">{name}</span> : null;
}
