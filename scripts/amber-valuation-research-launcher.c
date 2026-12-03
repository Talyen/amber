// Give the registered macOS background item an Amber name while the scheduler runs in Node.
#include <stdio.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fputs("The Amber scheduler requires its Node executable.\n", stderr);
        return 64;
    }
    execv(argv[1], &argv[1]);
    perror("Could not start the Amber scheduler");
    return 71;
}
