import mongoose from "mongoose";

const ticketSchema = new mongoose.Schema({
  id: String,
  department: String,
  service: String,
  category: String,
  priority: String,
  assignedId: String,   
  assignedTo: String,
  status: String,
  createdOn: String,
  completedOn: String,
  estimatedTime: Number,
  completedTime: Number,
});

export default mongoose.model("Ticket", ticketSchema);
