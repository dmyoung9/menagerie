import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useConfirmation } from '@/hooks/use-confirmation';
import { EngineCatalog } from './EngineCatalog';
import { api, Empty, Menu, message, type Registry } from './ui';
import type { DeploymentActions, Job, Runtime } from './types';

export function EnginesPage({
  data,
  edit,
  inspect,
  install,
  pull,
  engineQueued,
  refresh,
}: {
  data: Registry;
  edit: DeploymentActions['edit'];
  inspect: (title: string, value: unknown) => void;
  install: () => void;
  pull: () => void;
  engineQueued: (recipeId: string, receipt: Job) => void;
  refresh: () => void;
}) {
  const { confirm, confirmation } = useConfirmation();
  const [notice, setNotice] = useState('');
  async function removeEngine(runtime: Runtime) {
    if (
      !(await confirm(
        `Remove ${runtime.name} and its installed files? Referenced engines cannot be removed.`,
      ))
    )
      return;
    try {
      await api(
        `/api/registry/runtimes/${runtime.id}/delete?remove_files=true`,
        {},
      );
      refresh();
      setNotice('Engine removed.');
    } catch (e) {
      setNotice(message(e));
    }
  }
  const jumpTo = (id: string) => document.getElementById(id)?.focus();
  return (
    <>
      {confirmation}
      <p className="muted mb-3">
        Install and manage the builds that run your models. Manage running
        instances in <a href="#/deployments">Deployments</a>.
      </p>
      <div
        className="actions mb-5"
        role="group"
        aria-label="Jump to engine section"
      >
        <Button variant="outline" onClick={() => jumpTo('installed-engines')}>
          Installed engines
        </Button>
        <Button variant="outline" onClick={() => jumpTo('install-engine')}>
          Install an engine
        </Button>
      </div>
      <section className="mb-6" aria-labelledby="installed-engines">
        <h2 id="installed-engines" tabIndex={-1}>
          Installed engines
        </h2>
        {notice && <p role="status">{notice}</p>}
        <div className="engine-list">
          {(data.runtimes || []).map((r) => (
            <section className="engine-row" key={r.id}>
              <div>
                <h3>{r.name}</h3>
                <p className="muted">{r.engine}</p>
              </div>
              <div>
                <Badge
                  variant="secondary"
                  className="max-w-full whitespace-normal break-words"
                >
                  {r.managed ? 'Managed' : r.execution_kind}
                </Badge>
              </div>
              <div className="card-actions">
                <Button
                  variant="outline"
                  type="button"
                  onClick={() => inspect(r.name, r)}
                >
                  Details
                </Button>
                <Menu label={'Actions for ' + r.name}>
                  <DropdownMenuItem onClick={() => edit('runtimes', r)}>
                    Edit
                  </DropdownMenuItem>
                  {r.managed ? (
                    <DropdownMenuItem onClick={() => removeEngine(r)}>
                      Remove engine files
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onClick={() => edit('runtimes', r, true)}>
                      Duplicate
                    </DropdownMenuItem>
                  )}
                </Menu>
              </div>
            </section>
          ))}
        </div>
        {!data.runtimes?.length && <Empty title="No engines installed" />}
      </section>
      <EngineCatalog
        headingId="install-engine"
        runtimes={data.runtimes || []}
        jobs={data.jobs}
        installQueued={engineQueued}
        actions={
          <>
            <Button variant="outline" onClick={() => edit('runtimes')}>
              <Plus data-icon="inline-start" />
              Register existing engine
            </Button>
            <Button variant="outline" onClick={install}>
              Build from source
            </Button>
            <Button variant="outline" onClick={pull}>
              Pull image
            </Button>
          </>
        }
      />
    </>
  );
}
