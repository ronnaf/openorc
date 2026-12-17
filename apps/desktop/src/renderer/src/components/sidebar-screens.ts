import { readDashboardAhead } from "../lib/dashboard-reads";
import type { SidebarScreen } from "../lib/layout";
import type { Route } from "../lib/router";
import { Automation, GitPullRequest, LayoutGrid, ListTodo } from "./icons";

export interface Screen {
  id: SidebarScreen;
  label: string;
  Icon: typeof ListTodo;
  route: Route;
  /** The views that belong to the screen, so it reads as current on any of them. */
  views: Route["view"][];
  /** Starts the screen's reads for the project in focus, when the pointer or the keyboard reaches its row. */
  readAhead?: (projectId: string | null) => void;
}

/** The screens in the order the sidebar lists them. */
export const SCREENS: Screen[] = [
  { id: "dashboard", label: "Dashboard", Icon: LayoutGrid, route: { view: "dashboard" }, views: ["dashboard"], readAhead: (projectId) => readDashboardAhead(projectId, true) },
  { id: "tasks", label: "Tasks", Icon: ListTodo, route: { view: "tasks" }, views: ["tasks", "task", "newtask"] },
  { id: "pulls", label: "Pull requests", Icon: GitPullRequest, route: { view: "pulls" }, views: ["pulls", "pull"] },
  { id: "scheduled", label: "Automations", Icon: Automation, route: { view: "scheduled" }, views: ["scheduled", "automation", "newautomation"] },
];
