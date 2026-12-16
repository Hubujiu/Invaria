package desk

import "errors"

func record(tag string) error {
	if tag == "" {
		return errors.New("missing tag")
	}
	return nil
}

func LogFixed(tag string) error {
	return record(tag)
}
