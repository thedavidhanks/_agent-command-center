// Asana tasks for the task start form (spec section 6.13, item 1.2).
//
// Dave can start a task from one of his open Asana tasks. ACC copies the
// Asana task's title and notes into the first message and stores a link to
// it. ACC only reads Asana (spec section 6.10, item 10). The Asana service in
// src/server/asana implements this interface. Until the context wires it in,
// the default source reports that Asana is not connected.
import type { AsanaTask } from '../../shared/asana.js';
import type { Project } from '../../shared/types.js';
import { UnavailableError } from '../git/errors.js';

export interface AsanaTaskSource {
  /**
   * Fetches one Asana task for a project. It refuses a task whose workspace
   * is not the workspace of the project's Asana account (spec 6.10, item 8).
   */
  getTaskForProject(project: Project, gid: string): Promise<AsanaTask>;
}

export class UnavailableAsanaSource implements AsanaTaskSource {
  async getTaskForProject(): Promise<AsanaTask> {
    throw new UnavailableError('ACC cannot read Asana tasks yet, because the Asana service is not connected.');
  }
}
