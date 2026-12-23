package mcp

import (
	"github.com/google/jsonschema-go/jsonschema"
	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// resolvedSchemas is the SDK's cache of checked schemas, shared by all servers of the process. It
// never forgets: it holds one entry for each schema pointer it saw. So every schema a server gets must
// come from toolDefs or listAllBoards, which build each one once.
var resolvedSchemas = mcpsdk.NewSchemaCache()

// priorityEnum lists the five priorities for the priority properties of the input schemas.
var priorityEnum = []any{"none", "low", "medium", "high", "urgent"}

// inputSchema infers the input schema of a tool from T and lets edit tune it (edit may be nil).
// It returns nil when the schema cannot be inferred: a programming error, which
// TestServerRegistersAllTools catches (the SDK then infers the schema itself, which fails the same way
// at registration).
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

// withBoard adds the board input of a server for several boards, as the first one. null counts as
// missing, as in the other optional inputs.
func withBoard(s *jsonschema.Schema) *jsonschema.Schema {
	if s == nil {
		return nil
	}
	if s.Properties == nil {
		s.Properties = map[string]*jsonschema.Schema{}
	}
	s.Properties["board"] = &jsonschema.Schema{Types: []string{"string", "null"}, Description: "the board: its id or name from list_boards; " +
		"leave it out only when there is one board. " + askPerson}
	s.PropertyOrder = append([]string{"board"}, s.PropertyOrder...)
	return s
}
