def clean(raw):
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise TypeError("需要文本")
    return raw.strip()
