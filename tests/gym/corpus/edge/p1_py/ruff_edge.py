"""Edge case: TRY003 + EM101 exception hygiene."""


def fail_fast(flag: bool) -> None:
    if not flag:
        raise RuntimeError("flag must be enabled before running")
