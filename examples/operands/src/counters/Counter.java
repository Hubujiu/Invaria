public class Counter {
    int amount;
    int revision;

    public int inspect() {
        Counter local = this;
        return local.amount;
    }

    public int increment() {
        Counter local = this;
        return local.amount++;
    }
}
