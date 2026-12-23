function priorityWeight(value) {
  const priority = String(value ?? "").toLowerCase();
  if (priority === "critical") return 4;
  if (priority === "high") return 3;
  if (priority === "low") return 1;
  return 2;
}

module.exports = { priorityWeight };
