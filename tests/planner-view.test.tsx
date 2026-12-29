import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { mapTask } from "@/components/planner/planner-app";
import { PlannerView } from "@/components/planner/planner-view";
import {
  demoSyncState,
  makeDemoPeriods,
  makeDemoTasks,
} from "@/lib/demo-data";

function renderPlanner(
  overrides: Partial<React.ComponentProps<typeof PlannerView>> = {},
) {
  return render(
    <PlannerView
      date="2026-08-06"
      tasks={makeDemoTasks("2026-08-06")}
      carryoverTasks={[]}
      periods={makeDemoPeriods("2026-08-06")}
      syncState={demoSyncState}
      connected
      syncing={false}
      outboxCount={0}
      onDateChange={vi.fn()}
      onCreateTask={vi.fn()}
      onSetTaskStatus={vi.fn()}
      onUpdateTask={vi.fn()}
      onRescheduleTask={vi.fn()}
      onRemoveTask={vi.fn()}
      onRunSync={vi.fn()}
      onConfigurePush={vi.fn(async () => "Push-Test")}
      templates={[]}
      history={[]}
      devices={[]}
      onSaveTemplate={vi.fn(async () => "Vorlage gespeichert")}
      onApplyTemplate={vi.fn(async () => "Vorlage angewendet")}
      onExportData={vi.fn(async () => "Exportiert")}
      onRevokeDevice={vi.fn()}
      canDeleteAccount={false}
      onDeleteAccount={vi.fn()}
      onDiscardConflict={vi.fn()}
      {...overrides}
    />,
  );
}

describe("PlannerView", () => {
  it("zeigt Unterrichtsänderungen zusätzlich zur Farbe als Text", () => {
    renderPlanner();
    expect(screen.getAllByText("Entfällt").length).toBeGreaterThan(0);
    expect(screen.getByText("Vertretung")).toBeInTheDocument();
    expect(screen.getByText("Raum neu")).toBeInTheDocument();
  });

  it("öffnet das zugängliche Aufgaben-Sheet", () => {
    renderPlanner();
    fireEvent.click(screen.getByRole("button", { name: "Aufgabe" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Neue Aufgabe")).toBeInTheDocument();
  });

  it("macht Überspringen auch per Touch-Aktionsmenü erreichbar", async () => {
    const user = userEvent.setup();
    const onSetTaskStatus = vi.fn();
    const task = makeDemoTasks("2026-08-06").find(
      (candidate) => candidate.startMinutes !== undefined,
    )!;
    renderPlanner({ tasks: [task], onSetTaskStatus });

    await user.click(
      screen.getByRole("button", { name: `${task.title}: Aktionen` }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Überspringen" }));

    expect(onSetTaskStatus).toHaveBeenCalledWith(task, "skipped");
  });
  it("zeigt Entscheiden für eine serverseitig verknüpfte ausgefallene Stunde", async () => {
    const user = userEvent.setup();
    const date = "2026-08-06";
    const periods = makeDemoPeriods(date);
    const cancelledPeriod = periods.find((period) => period.status === "cancelled");
    expect(cancelledPeriod).toBeDefined();

    const linkedTask = mapTask(
      {
        _id: "server-linked-task",
        _creationTime: 1,
        clientTaskId: "server-linked-task",
        title: "Notizen fertigstellen",
        dateKey: date,
        isInbox: false,
        timeZone: "Europe/Berlin",
        priority: "high",
        status: "open",
        linkedPeriodExternalId: cancelledPeriod!.externalId,
        isDeleted: false,
        createdAt: 1,
        updatedAt: 1,
        serverVersion: 1,
        changeSequence: 1,
      } as Parameters<typeof mapTask>[0],
      date,
      "heuristic-fallback-must-not-win",
    );

    render(
      <PlannerView
        date={date}
        tasks={[linkedTask]}
        carryoverTasks={[]}
        periods={periods}
        syncState={demoSyncState}
        connected
        syncing={false}
        outboxCount={0}
        onDateChange={vi.fn()}
        onCreateTask={vi.fn()}
        onSetTaskStatus={vi.fn()}
        onUpdateTask={vi.fn()}
        onRescheduleTask={vi.fn()}
        onRemoveTask={vi.fn()}
        onRunSync={vi.fn()}
        onConfigurePush={vi.fn(async () => "Push-Test")}
        templates={[]}
        history={[]}
        devices={[]}
        onSaveTemplate={vi.fn(async () => "Vorlage gespeichert")}
        onApplyTemplate={vi.fn(async () => "Vorlage angewendet")}
        onExportData={vi.fn(async () => "Exportiert")}
        onRevokeDevice={vi.fn()}
        canDeleteAccount={false}
        onDeleteAccount={vi.fn()}
        onDiscardConflict={vi.fn()}
      />,
    );

    expect(linkedTask.linkedPeriodExternalId).toBe(cancelledPeriod!.externalId);
    await user.click(screen.getByRole("button", { name: "Entscheiden" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Deutsch um 09:35 entfällt." }),
    ).toBeInTheDocument();
  });
});
