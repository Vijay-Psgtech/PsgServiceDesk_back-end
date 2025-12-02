import mongoose from "mongoose";

const teamMemberSchema = new mongoose.Schema({
  id: String,
  name: String,
  leaveDates: [String],
});

export default mongoose.model("TeamMember", teamMemberSchema);
