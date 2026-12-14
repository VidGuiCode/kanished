package mcp

import "github.com/google/jsonschema-go/jsonschema"

// priorityEnum lists the five priorities for the priority properties of the input schemas.
var priorityEnum = []any{"none", "low", "medium", "high", "urgent"}

// inputSchema infers the input schema of a tool from T and lets edit tune it (edit may be nil).
// It returns nil when the schema cannot be inferred: a programming error, which
// TestServerRegistersAllTools catches (addTool then falls back to the SDK's own inference, which
// fails the same way at registration).
func inputSchema[T any](edit func(*jsonschema.Schema)) *jsonschema.Schema {
	s, err := jsonschema.For[T](nil)
	if err != nil {
		return nil
	}
	if edit != nil {
		edit(s)
	}
	return s
}

// withPriorityEnum adds the priority enum to the "priority" property.
func withPriorityEnum(s *jsonschema.Schema) {
	if p, ok := s.Properties["priority"]; ok && p != nil {
		p.Enum = priorityEnum
	}
}

// withNullableDates makes startDate and dueDate a string or null (null clears the date).
func withNullableDates(s *jsonschema.Schema) {
	if s.Properties == nil {
		s.Properties = map[string]*jsonschema.Schema{}
	}
	s.Properties["startDate"] = &jsonschema.Schema{Types: []string{"string", "null"},
		Description: "the start date, YYYY-MM-DD; null clears it; leave it out to keep it"}
	s.Properties["dueDate"] = &jsonschema.Schema{Types: []string{"string", "null"},
		Description: "the due date, YYYY-MM-DD; null clears it; leave it out to keep it"}
}
