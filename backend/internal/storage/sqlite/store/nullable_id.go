package store

// optionalID maps an empty id to a NULL column.
func optionalID[T ~string](id T) *T {
	if id == "" {
		return nil
	}
	return &id
}

// idValue maps a nullable id column back to the empty id.
func idValue[T ~string](id *T) T {
	if id == nil {
		return ""
	}
	return *id
}
