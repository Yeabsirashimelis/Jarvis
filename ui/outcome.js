// How an action in the activity log ended, shared by the Command Center and the log page.

/** One word for how an action ended, and the class that colours it. */
export function outcome(entry) {
  switch (entry.decision) {
    case "blocked":
      return ["Refused", "blocked"];
    case "declined":
      return ["Declined", "declined"];
    case "expired":
      return ["No answer", "expired"];
    case "cancelled":
      return ["Cancelled", "cancelled"];
  }
  if (entry.status === "running") return [entry.decision === "approved" ? "Approved" : "Running", "running"];
  if (entry.status === "failed") return ["Failed", "failed"];
  return ["Done", "done"];
}
