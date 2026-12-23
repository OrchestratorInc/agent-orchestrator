package agentauth

import "errors"

func captureBrowser(string, func(string)) (command string, stop func(), err error) {
	return "", nil, errors.ErrUnsupported
}
