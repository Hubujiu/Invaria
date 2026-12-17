from labels import clean


def display_name(nickname, account):
    try:
        label = clean(nickname)
    except TypeError:
        return 400, "昵称格式错误"
    if label:
        return 200, label
    return 200, account
